import type { IndeedJobSource } from "./indeed-searches.js";

/** Plataformas de vagas baseadas em quadro (board) público de uma empresa. */
export type BoardProvider = "greenhouse" | "lever" | "ashby" | "inhire";

/** Fonte de vagas de uma empresa em uma plataforma baseada em quadro. */
export interface BoardJobSource {
  provider: BoardProvider;
  identifier: string;
}

/** Parâmetros de uma busca por termo no LinkedIn Jobs. */
export interface LinkedInJobSource {
  provider: "linkedin";
  searchTerm: string;
  location?: string;
  geoId?: string;
  isRemote?: boolean;
  resultsWanted?: number;
}

/** Fonte de vagas suportada pelo pipeline. */
export type JobSource = BoardJobSource | LinkedInJobSource | IndeedJobSource;

/**
 * Fontes validadas para o MVP 1.0 (quadros públicos de empresa).
 *
 * Inclui os quadros da Greenhouse, Lever e Ashby e as páginas de carreira
 * públicas da InHire, cujo identificador é o tenant enviado no cabeçalho
 * `X-Tenant`. A InHire não expõe descoberta automática de tenants, então cada
 * empresa é listada explicitamente e precisa ser validada antes de entrar.
 *
 * As buscas do LinkedIn (v2.0) não são estáticas: ficam em `linkedin-searches.ts`
 * e são selecionadas por lote em `services/linkedin-search-rotation.ts`.
 */
export const BOARD_JOB_SOURCES: readonly BoardJobSource[] = [
  { provider: "greenhouse", identifier: "stripe" },
  { provider: "lever", identifier: "Flex" },
  { provider: "ashby", identifier: "Ashby" },
  { provider: "inhire", identifier: "celcoin" },
  { provider: "inhire", identifier: "cappta" },
  { provider: "inhire", identifier: "contabilizei" },
  { provider: "inhire", identifier: "jump" },
  { provider: "inhire", identifier: "avenue" },
  { provider: "inhire", identifier: "eveo" },
  { provider: "inhire", identifier: "v360" },
  { provider: "inhire", identifier: "programmers" },
  { provider: "inhire", identifier: "bionexo" },
  { provider: "inhire", identifier: "netrin" },
  { provider: "inhire", identifier: "neoway" },
  { provider: "inhire", identifier: "olist" },
  { provider: "inhire", identifier: "premiersoft" },
  { provider: "inhire", identifier: "radix" },
  { provider: "inhire", identifier: "audaces" },
  { provider: "inhire", identifier: "cielo" },
  { provider: "inhire", identifier: "alelo" },
  { provider: "inhire", identifier: "pravaler" },
  { provider: "inhire", identifier: "alice" },
  { provider: "inhire", identifier: "queropassagem" },
  { provider: "inhire", identifier: "fiap" },
  { provider: "inhire", identifier: "livup" },
];
