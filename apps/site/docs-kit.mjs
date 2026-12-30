// Thin re-export of the vendored docs-kit modules used by docs-index.mjs.
// Paired with docs-kit.d.mts so tsconfig.build.json type-checks our build scripts
// without modifying or checking the vendored public/docs-kit/ files.
export * as escape from "./public/docs-kit/escape.js";
export * as frontMatter from "./public/docs-kit/front-matter.js";
export * as ids from "./public/docs-kit/ids.js";
export * as manifest from "./public/docs-kit/manifest.js";
export * as markdown from "./public/docs-kit/markdown.js";
export * as publish from "./public/docs-kit/publish.js";
export { llmsDocs } from "./public/docs-kit/node/llms.mjs";
export { exampleBundle, exampleEntries, examplePage } from "./public/docs-kit/node/examples.mjs";
