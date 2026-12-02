import type { Job, WorkplaceType } from "../types/job.js";
import { htmlToText } from "./html-to-text.js";

/** Origem das vagas. */
const SOURCE = "inhire";

/** Endpoint público da Página de Carreira da InHire. */
const API_BASE_URL = "https://api.inhire.app/job-posts/public/pages";

/** Tempo máximo de espera pela resposta da InHire (ms). */
const REQUEST_TIMEOUT_MS = 10_000;

/** Nº de detalhes buscados em paralelo por tenant. */
const DETAIL_CONCURRENCY = 4;

/** Intervalo mínimo entre requisições de detalhe, para respeitar o limite (ms). */
const DETAIL_PACING_MS = 200;

/** Espera padrão em um 429 sem cabeçalho `Retry-After` (segundos). */
const RETRY_AFTER_FALLBACK_SECONDS = 5;

/** Teto de espera em um 429, mesmo com `Retry-After` maior (segundos). */
const MAX_RETRY_AFTER_SECONDS = 30;

/** Vaga como retornada na listagem da InHire (apenas campos usados). */
interface InHireJobSummary {
  jobId: string;
  displayName: string;
  status?: string;
  workplaceType?: string;
  location?: string;
}

/** Detalhe de uma vaga da InHire (apenas campos usados). */
interface InHireJobDetail {
  description?: string;
  contractType?: string[];
  publishedAt?: string;
  workplaceType?: string;
  location?: string;
}

/** Resposta da listagem de vagas da InHire. */
interface InHireJobsPageResponse {
  jobsPage?: InHireJobSummary[];
}

/**
 * Erro de resposta HTTP da InHire.
 *
 * Preserva o `status` para permitir tratativas específicas (como nova tentativa
 * em 429) e o `retryAfter` do cabeçalho `Retry-After`, em segundos.
 */
class InHireHttpError extends Error {
  readonly status: number;
  readonly retryAfter: number | null;

  constructor(message: string, status: number, retryAfter: number | null) {
    super(message);
    this.name = "InHireHttpError";
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

/**
 * Lista as vagas publicadas de um tenant da InHire, sem o detalhe.
 *
 * A listagem pública não traz descrição, contrato nem data de publicação; esses
 * campos vêm apenas de {@link fetchInHireJobDetail}.
 *
 * @param tenant Identificador do tenant, enviado no cabeçalho `X-Tenant`.
 * @throws {Error} Se a resposta HTTP não for 200.
 */
export async function listInHireJobs(tenant: string): Promise<Job[]> {
  const data = await fetchInHireJson<InHireJobsPageResponse>(tenant, "");
  // `jobsPage` pode vir ausente (não apenas vazio) para tenants sem vagas;
  // sem o fallback, um `.filter` em `undefined` estouraria com um TypeError.
  const jobsPage = data.jobsPage ?? [];

  return jobsPage.filter(isPublished).map((job) => {
    const workplaceType = toWorkplaceType(job.workplaceType);

    return {
      id: job.jobId,
      title: job.displayName,
      company: tenant,
      location: job.location ?? "",
      remote: workplaceType === "remote",
      description: "",
      url: `https://${tenant}.inhire.app/vagas/${encodeURIComponent(job.jobId)}`,
      source: SOURCE,
      workplaceType,
    };
  });
}

/**
 * Coleta as vagas de um tenant da InHire, completando as aprovadas com o detalhe.
 *
 * A listagem vem sem descrição, contrato e data; o detalhe os fornece. O
 * critério `shouldFetchDetail` decide quais vagas merecem essa requisição extra
 * e é aplicado sobre a vaga da listagem (título e modalidade já bastam para os
 * filtros de cargo, senioridade e localização). Sem o critério, todas são
 * detalhadas. As vagas rejeitadas são descartadas: não seguem ao pipeline nem
 * como vaga sem descrição.
 *
 * @param tenant Identificador do tenant, enviado no cabeçalho `X-Tenant`.
 * @param shouldFetchDetail Decide, por vaga da listagem, se o detalhe deve ser
 *   buscado. Quando omitido, todas as vagas são detalhadas.
 * @throws {Error} Se a listagem falhar.
 */
export async function fetchInHireJobs(
  tenant: string,
  shouldFetchDetail?: (job: Job) => boolean,
): Promise<Job[]> {
  const listed = await listInHireJobs(tenant);
  const approved = shouldFetchDetail
    ? listed.filter((job) => shouldFetchDetail(job))
    : listed;

  const detailed = await mapWithLimit(approved, (job) =>
    fetchInHireJobDetailSafely(tenant, job),
  );

  return detailed.filter((job): job is Job => job !== null);
}

/**
 * Completa uma vaga da listagem com os dados do detalhe da InHire.
 *
 * Devolve uma cópia da vaga recebida (a original não é alterada): a listagem
 * pública omite descrição, contrato e data de publicação, que vêm do detalhe.
 * A modalidade normalizada e a localização traduzida também são resolvidas
 * aqui, reaproveitando o que a listagem já trazia quando o detalhe não informa.
 *
 * @param tenant Identificador do tenant, enviado no cabeçalho `X-Tenant`.
 * @param job Vaga vinda da listagem.
 * @throws {Error} Se a resposta HTTP do detalhe não for 200.
 */
export async function fetchInHireJobDetail(
  tenant: string,
  job: Job,
): Promise<Job> {
  const detail = await fetchInHireJson<InHireJobDetail>(
    tenant,
    `/${encodeURIComponent(job.id)}`,
  );

  const contractTypes = pickContractTypes(detail.contractType);
  // O detalhe tem precedência; sem ele, mantém-se o que a listagem informou.
  const workplaceType = toWorkplaceType(detail.workplaceType) ?? job.workplaceType;
  const location = localizeCountry(
    detail.location?.trim() ? detail.location : job.location,
  );

  return {
    ...job,
    description: buildDescription(contractTypes, detail.description),
    contractTypes,
    publishedAt: validPublishedAt(detail.publishedAt) ?? job.publishedAt,
    workplaceType,
    remote: workplaceType === "remote",
    location,
  };
}

/**
 * Consulta um caminho do endpoint público da InHire e devolve o JSON convertido.
 *
 * Centraliza cabeçalho, timeout e tratamento de erro: a listagem usa o caminho
 * vazio e o detalhe usa `/${encodeURIComponent(jobId)}`. Quem chama informa, via
 * parâmetro de tipo, o formato de JSON esperado.
 *
 * @param tenant Identificador do tenant, enviado no cabeçalho `X-Tenant`.
 * @param path Caminho anexado a `API_BASE_URL` (vazio para a listagem).
 * @throws {Error} Se a resposta HTTP não for 200.
 */
async function fetchInHireJson<T>(tenant: string, path: string): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    headers: { "X-Tenant": tenant },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (response.status !== 200) {
    throw new InHireHttpError(
      `Falha ao consultar a InHire (tenant "${tenant}"): ${response.status} ${response.statusText}${await describeFailure(response)}`,
      response.status,
      parseRetryAfter(response),
    );
  }

  return (await response.json()) as T;
}

/**
 * Busca o detalhe de uma vaga, isolando a falha por vaga.
 *
 * Em um 429, respeita o `Retry-After` e tenta uma única vez de novo; se falhar
 * outra vez (ou por qualquer outro motivo), registra no log e devolve `null`,
 * para não perder as demais vagas do tenant.
 */
async function fetchInHireJobDetailSafely(
  tenant: string,
  job: Job,
): Promise<Job | null> {
  try {
    return await fetchInHireJobDetail(tenant, job);
  } catch (error) {
    if (!isRateLimited(error)) {
      return reportDetailFailure(tenant, job, error);
    }

    try {
      await sleep(retryDelayMs(error.retryAfter));
      return await fetchInHireJobDetail(tenant, job);
    } catch (retryError) {
      return reportDetailFailure(tenant, job, retryError);
    }
  }
}

/** Um 429 sinaliza limite de requisições e permite uma nova tentativa. */
function isRateLimited(error: unknown): error is InHireHttpError {
  return error instanceof InHireHttpError && error.status === 429;
}

/** Espera antes da nova tentativa: o `Retry-After`, limitado por um teto (ms). */
function retryDelayMs(retryAfter: number | null): number {
  const seconds = retryAfter ?? RETRY_AFTER_FALLBACK_SECONDS;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_SECONDS * 1000);
}

/** Registra a falha do detalhe e descarta apenas aquela vaga. */
function reportDetailFailure(tenant: string, job: Job, error: unknown): null {
  const message = error instanceof Error ? error.message : String(error);

  console.warn(
    `InHire: falha ao buscar o detalhe da vaga ${job.id} em "${tenant}": ${message}`,
  );

  return null;
}

/**
 * Executa `worker` para cada item com paralelismo e ritmo limitados.
 *
 * No máximo {@link DETAIL_CONCURRENCY} tarefas rodam ao mesmo tempo e o início
 * de cada uma respeita um intervalo mínimo de {@link DETAIL_PACING_MS} desde a
 * anterior. A pausa é intencional: a documentação cita 20 req/s para acesso
 * autenticado, valor que não é garantido para o endpoint público.
 */
async function mapWithLimit<T, R>(
  items: readonly T[],
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  let nextAllowedAt = 0;

  async function run(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;

      const now = Date.now();
      const waitMs = Math.max(0, nextAllowedAt - now);
      nextAllowedAt = Math.max(nextAllowedAt, now) + DETAIL_PACING_MS;

      if (waitMs > 0) {
        await sleep(waitMs);
      }

      results[index] = await worker(items[index]);
    }
  }

  const runners = Array.from(
    { length: Math.min(DETAIL_CONCURRENCY, items.length) },
    () => run(),
  );

  await Promise.all(runners);

  return results;
}

/** Aguarda `ms` milissegundos. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Considera publicada a vaga cujo `status` é "published" ou está ausente.
 *
 * A listagem pública da InHire já retorna apenas vagas publicadas, então a
 * ausência de `status` não deve descartar a vaga silenciosamente quando um
 * tenant omite o campo; apenas um status explícito diferente é descartado.
 */
function isPublished(job: InHireJobSummary): boolean {
  return job.status === undefined || job.status === "published";
}

/** Modalidades da InHire reconhecidas, chaveadas já normalizadas (sem hífen). */
const WORKPLACE_TYPES: Record<string, WorkplaceType> = {
  remote: "remote",
  hybrid: "hybrid",
  onsite: "onsite",
};

/**
 * Normaliza o tipo de trabalho textual da InHire para {@link WorkplaceType}.
 *
 * Ausente ou vazio vira `undefined` (a fonte não informou o dado). Os valores
 * reconhecidos são comparados ignorando maiúsculas, acentos e hífen; qualquer
 * outro valor não vazio indica falha de inferência e vira `"unknown"`.
 */
function toWorkplaceType(value: string | undefined): WorkplaceType | undefined {
  const normalized = value
    ?.normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/-/g, "")
    .trim()
    .toLowerCase();

  if (!normalized) {
    return undefined;
  }

  return WORKPLACE_TYPES[normalized] ?? "unknown";
}

/**
 * Mantém apenas os tipos de contrato que são texto não vazio.
 *
 * Sem itens válidos, devolve `undefined` para não gravar uma lista vazia.
 */
function pickContractTypes(values: string[] | undefined): string[] | undefined {
  const picked = (values ?? []).filter(
    (value) => typeof value === "string" && value.trim() !== "",
  );

  return picked.length > 0 ? picked : undefined;
}

/**
 * Monta a descrição a partir do contrato e do texto da vaga.
 *
 * A linha de contratação identifica a origem do dado ("InHire") e o texto da
 * descrição é convertido de HTML. As partes são separadas por uma linha em
 * branco; sem contrato e sem descrição, o resultado é string vazia.
 */
function buildDescription(
  contractTypes: string[] | undefined,
  description: string | undefined,
): string {
  const parts: string[] = [];

  if (contractTypes) {
    parts.push(`Tipo de contratação (InHire): ${contractTypes.join(", ")}`);
  }

  const text = description ? htmlToText(description) : "";

  if (text !== "") {
    parts.push(text);
  }

  return parts.join("\n\n");
}

/** Mantém a data apenas quando é texto com `Date.parse` válido. */
function validPublishedAt(value: string | undefined): string | undefined {
  return typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? value
    : undefined;
}

/**
 * Troca o código de país final "BR" por "Brasil" em uma localização.
 *
 * Só o último elemento (após a última vírgula, sem espaços nas pontas) é
 * considerado, e apenas quando é exatamente "BR"; outros códigos (SG, US, PT,
 * MX) permanecem como estão. Vale para "BR" sozinho e para "São Paulo, SP, BR".
 */
function localizeCountry(location: string): string {
  const separatorIndex = location.lastIndexOf(",");
  const country = location.slice(separatorIndex + 1).trim();

  if (country !== "BR") {
    return location;
  }

  const head = separatorIndex === -1 ? "" : `${location.slice(0, separatorIndex)}, `;

  return `${head}Brasil`;
}

/**
 * Anexa o motivo do corpo da resposta de erro para facilitar a triagem no log.
 *
 * Um 404 costuma significar tenant fora da lista de páginas públicas: a InHire
 * responde "Tenant not found", sinal que vale distinguir dos demais erros.
 */
async function describeFailure(response: Response): Promise<string> {
  const label = response.status === 404 ? "tenant não encontrado" : "erro";

  try {
    const detail = (await response.text()).trim();
    return detail ? `, ${label}: ${detail.slice(0, 200)}` : `, ${label}`;
  } catch {
    return `, ${label}`;
  }
}

/**
 * Lê o cabeçalho `Retry-After` (segundos) da resposta.
 *
 * Devolve `null` quando o cabeçalho está ausente ou não é um número de segundos
 * válido; nesse caso a nova tentativa usa a espera padrão.
 */
function parseRetryAfter(response: Response): number | null {
  const header = response.headers.get("retry-after");

  if (!header) {
    return null;
  }

  const seconds = Number(header.trim());

  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}
