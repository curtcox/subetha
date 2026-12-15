// Mounts the docs kit's search box (devicebasedauth.org DX6) on docs pages that have a
// [data-docs-search] element: subetha's index first, then hashbin.org, cronly.org and
// devicebasedauth.org in the background. Queries never leave the browser.
import { mountSearch } from "./docs-kit/search-ui.js";

for (const host of document.querySelectorAll("[data-docs-search]")) mountSearch(host);
