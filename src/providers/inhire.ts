import type { Job, WorkplaceType } from "../types/job.js";
import { htmlToText } from "./html-to-text.js";

/** Origem das vagas. */
const SOURCE = "inhire";

/** Endpoint público da Página de Carreira da InHire. */
const API_BASE_URL = "https://api.inhire.app/job-posts/public/pages";

/** Tempo máximo de espera pela resposta da InHire (ms). */
const REQUEST_TIMEOUT_MS = 10_000;

/** Máximo de requisições simultâneas à InHire em todo o módulo (listagem e detalhe). */
const MAX_CONCURRENT_REQUESTS = 4;

/** Intervalo mínimo entre inícios de requisições à InHire em todo o módulo (ms). */
const REQUEST_PACING_MS = 200;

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

/**
 * Detalhe de uma vaga da InHire (apenas campos usados).
 *
 * Os campos com vocabulário livre ficam como `unknown` de propósito: a API
 * pode mandar outro tipo (ex.: `contractType` como texto em vez de lista) e a
 * validação acontece na hora do uso, sem `any` e sem lançar exceção.
 */
interface InHireJobDetail {
  description?: unknown;
  contractType?: unknown;
  publishedAt?: string;
  workplaceType?: unknown;
  location?: unknown;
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
 * Emite uma linha de resumo por tenant com os números da coleta (listadas,
 * descartadas pelo critério, detalhes obtidos e falhas de detalhe), sem expor
 * descrições nem quaisquer dados sensíveis. As requisições concorrem pelo
 * portão global do módulo, então tenants coletados em paralelo não somam
 * paralelismo nem ritmo além do limite.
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
  const discarded = listed.length - approved.length;

  const detailed = await Promise.all(
    approved.map((job) => fetchInHireJobDetailSafely(tenant, job)),
  );

  const jobs = detailed.filter((job): job is Job => job !== null);
  const detailFailures = detailed.length - jobs.length;

  console.log(
    `InHire (${tenant}): ${listed.length} listadas | ${discarded} descartadas pelo critério | ${jobs.length} detalhes obtidos | ${detailFailures} falhas de detalhe`,
  );

  return jobs;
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
  // Se o detalhe traz um valor não reconhecido (normalizaria para "unknown"),
  // a listagem não deve ser sobrescrita por uma inferência pior.
  const detailWorkplaceType = toWorkplaceType(detail.workplaceType);
  const workplaceType =
    detailWorkplaceType === undefined || detailWorkplaceType === "unknown"
      ? job.workplaceType
      : detailWorkplaceType;
  const location = localizeCountry(
    typeof detail.location === "string" && detail.location.trim() !== ""
      ? detail.location
      : job.location,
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
 * Centraliza cabeçalho, timeout, tratamento de erro e o portão global de
 * requisições: a listagem usa o caminho vazio e o detalhe usa
 * `/${encodeURIComponent(jobId)}`, e ambos passam por {@link withRequestSlot}.
 * Quem chama informa, via parâmetro de tipo, o formato de JSON esperado.
 *
 * @param tenant Identificador do tenant, enviado no cabeçalho `X-Tenant`.
 * @param path Caminho anexado a `API_BASE_URL` (vazio para a listagem).
 * @throws {Error} Se a resposta HTTP não for 200.
 */
async function fetchInHireJson<T>(tenant: string, path: string): Promise<T> {
  return withRequestSlot(async () => {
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
  });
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
 * Portão global de requisições à InHire.
 *
 * Como o `index.ts` coleta os tenants em paralelo, um limite por chamada não
 * bastaria: `active` e `nextAllowedAt` no escopo do módulo fazem TODAS as
 * requisições da InHire (listagem e detalhe, de qualquer tenant) dividirem o
 * mesmo teto de simultaneidade e o mesmo ritmo de início.
 */
const requestGate = {
  active: 0,
  nextAllowedAt: 0,
  waiters: [] as Array<() => void>,
};

/**
 * Executa `task` sob o portão global.
 *
 * No máximo {@link MAX_CONCURRENT_REQUESTS} tarefas rodam ao mesmo tempo e o
 * início de cada uma respeita um intervalo mínimo de {@link REQUEST_PACING_MS}
 * desde a anterior. A pausa é intencional: a documentação cita 20 req/s para
 * acesso autenticado, valor que não é garantido para o endpoint público.
 */
async function withRequestSlot<T>(task: () => Promise<T>): Promise<T> {
  await acquireRequestSlot();

  try {
    await waitForPacing();
    return await task();
  } finally {
    releaseRequestSlot();
  }
}

/** Aguarda uma vaga no portão global, entrando na fila quando o teto é atingido. */
function acquireRequestSlot(): Promise<void> {
  if (requestGate.active < MAX_CONCURRENT_REQUESTS) {
    requestGate.active += 1;
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    requestGate.waiters.push(() => {
      requestGate.active += 1;
      resolve();
    });
  });
}

/** Libera a vaga e passa a vez ao próximo da fila, se houver. */
function releaseRequestSlot(): void {
  requestGate.active -= 1;
  requestGate.waiters.shift()?.();
}

/** Respeita o intervalo mínimo entre inícios, reservando o próximo horário. */
async function waitForPacing(): Promise<void> {
  const now = Date.now();
  const waitMs = Math.max(0, requestGate.nextAllowedAt - now);
  requestGate.nextAllowedAt =
    Math.max(requestGate.nextAllowedAt, now) + REQUEST_PACING_MS;

  if (waitMs > 0) {
    await sleep(waitMs);
  }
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
function toWorkplaceType(value: unknown): WorkplaceType | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value
    .normalize("NFD")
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
 * Normaliza os tipos de contrato informados pela InHire.
 *
 * Aceita `unknown` porque a API usa vocabulário livre: uma lista é filtrada
 * para manter apenas textos não vazios e um texto não vazio vira uma lista de
 * um item (ex.: "PJ" vira ["PJ"]). Outros tipos são ignorados sem lançar erro,
 * e sem itens válidos o resultado é `undefined`, para não gravar lista vazia.
 */
function pickContractTypes(value: unknown): string[] | undefined {
  if (typeof value === "string") {
    const text = value.trim();

    return text !== "" ? [text] : undefined;
  }

  if (!Array.isArray(value)) {
    return undefined;
  }

  const picked = value.filter(
    (item) => typeof item === "string" && item.trim() !== "",
  );

  return picked.length > 0 ? picked : undefined;
}

/**
 * Monta a descrição a partir do contrato e do texto da vaga.
 *
 * A linha de contratação identifica a origem do dado ("InHire") e o texto da
 * descrição é convertido de HTML. As partes são separadas por uma linha em
 * branco; sem contrato e sem descrição, o resultado é string vazia. A descrição
 * chega como `unknown`: só texto é convertido, qualquer outro tipo é ignorado.
 */
function buildDescription(
  contractTypes: string[] | undefined,
  description: unknown,
): string {
  const parts: string[] = [];

  if (contractTypes) {
    parts.push(`Tipo de contratação (InHire): ${contractTypes.join(", ")}`);
  }

  const text = typeof description === "string" ? htmlToText(description) : "";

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
