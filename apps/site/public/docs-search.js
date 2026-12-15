// Mounts the docs kit's search box (devicebasedauth.org DX6) on docs pages that have a
// [data-docs-search] element: subetha's index first, then hashbin.org, cronly.org and
// devicebasedauth.org in the background. Queries never leave the browser. A build under a base
// path (GitHub Pages) marks <body data-docs-base>, and the index is read from under it.
import { mountSearch } from "./docs-kit/search-ui.js";
import { basedFetcher } from "./docs-base.js";

const base = document.body.dataset.docsBase;
const options = base && base !== "/" ? { fetcher: basedFetcher(base, location.origin) } : {};
for (const host of document.querySelectorAll("[data-docs-search]")) mountSearch(host, options);
