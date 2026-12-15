// Types for docs-index.mjs (plain ESM so build.mjs can run it under Node without a compile step).
export interface DocsEntry {
  id: string;
  kind: string;
  site: string;
  title: string;
  summary: string;
  url: string;
  status: string;
  links: Record<string, string[]>;
  [member: string]: unknown;
}
export const INDEX_DIR: string;
export function buildDocsIndex(): {
  entries: DocsEntry[];
  pages: Map<string, { title: string; description: string; body: string }>;
  files: Map<string, string>;
  problems: string[];
  resolveUrl: (id: string) => string | null;
};
export function driftProblems(files: Map<string, string>): string[];
export function manifestProblems(manifest: unknown): string[];
export const ORIGIN: string;
export const SITE_MANIFESTS_DIR: string;
export function linkIds(md: string, resolveUrl: (id: string) => string | null): string;
export function llmsDocsText(entries: DocsEntry[]): string;
