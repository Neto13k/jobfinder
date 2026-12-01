import type { Job, WorkplaceType } from "../types/job.js";
import { htmlToText } from "./html-to-text.js";

/** Origem das vagas. */
const SOURCE = "inhire";

/** Endpoint público da Página de Carreira da InHire. */
const API_BASE_URL = "https://api.inhire.app/job-posts/public/pages";

/** Tempo máximo de espera pela resposta da InHire (ms). */
const REQUEST_TIMEOUT_MS = 10_000;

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
 * Busca as vagas publicadas de um tenant da InHire e as normaliza para {@link Job}.
 *
 * A listagem pública não traz descrição nem data de publicação, então esses
 * campos não são preenchidos.
 *
 * @param tenant Identificador do tenant, enviado no cabeçalho `X-Tenant`.
 * @throws {Error} Se a resposta HTTP não for 200.
 */
export async function fetchInHireJobs(tenant: string): Promise<Job[]> {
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
    throw new Error(
      `Falha ao consultar a InHire (tenant "${tenant}"): ${response.status} ${response.statusText}${await describeFailure(response)}`,
    );
  }

  return (await response.json()) as T;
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
