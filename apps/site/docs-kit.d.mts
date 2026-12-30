// Type declarations for docs-kit.mjs (vendored public/docs-kit/ modules).
export const escape: {
  escapeHtml(s: unknown): string;
  safeHref(url: string): string;
};
export const frontMatter: {
  splitFrontMatter(raw: string, file: string): { data: Record<string, any>; body: string };
};
export const ids: {
  readonly LINK_TYPES: readonly string[];
  makeId(site: string, kind: string, slug: string): string;
  slugOf(id: string): string;
  parseId(id: string): { site: string; kind: string; slug: string } | null;
};
export const manifest: {
  addReverseLinks(entries: any[]): void;
  createResolver(manifests: any[]): {
    url(id: string, fromOrigin?: string): string | null;
    get(id: string): any;
  };
  manifestProblems(manifest: unknown): string[];
};
export const markdown: {
  renderMarkdown(
    md: string,
    opts?: { resolve?: (id: string) => string | null; headingOffset?: number },
  ): { html: string; headings: { text: string }[] };
};
export const publish: {
  firstSentence(text: string): string;
  readHtmlPage(html: string, file: string): any;
  manifestFiles(
    meta: { site: string; origin: string; generatedBy: string },
    entries: any[],
  ): { files: Map<string, string>; problems: string[] };
  entryRecords(entry: any, extra?: Record<string, unknown>): any[];
  searchIndexFiles(
    meta: { site: string; origin: string; siblings: string[]; synonyms: Record<string, string[]> },
    records: any[],
  ): Map<string, string>;
};
export function llmsDocs(opts: { name: string; origin: string; entries: any[]; intro: string }): string;
export function exampleEntries(dir: string, opts: { site: string }): any[];
export function examplePage(
  entry: any,
  context: {
    resolve(id: string): any;
    url(id: string): string | null;
    sourceUrl(file: string): string;
  },
): string;
export function exampleBundle(entry: any): Record<string, unknown>;
