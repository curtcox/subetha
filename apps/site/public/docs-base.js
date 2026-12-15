// The docs kit's search box loads root-absolute /docs/search-index*.json and links results
// root-relative. Under a base path (the GitHub Pages copy at /subetha/) both miss, so the page
// passes this fetcher: it reads this site's index files under the base and makes their record URLs
// absolute under it. Sibling sites' indexes (absolute URLs) pass through unchanged.

/**
 * @param {string} base the site's base path, e.g. "/subetha/"
 * @param {string} origin this page's origin
 * @param {typeof fetch} [fetcher]
 * @returns {typeof fetch}
 */
export function basedFetcher(base, origin, fetcher = fetch) {
  const prefix = base.replace(/\/?$/, "/");
  const under = (path) => new URL(prefix + path.replace(/^\/+/, ""), origin).href;
  return async (url, init) => {
    if (typeof url !== "string" || !url.startsWith("/") || url.startsWith("//")) return fetcher(url, init);
    const response = await fetcher(under(url), init);
    if (!response.ok) return response;
    const body = await response.json();
    if (Array.isArray(body.records)) body.records = body.records.map((record) => (typeof record.url === "string" && record.url.startsWith("/") ? { ...record, url: under(record.url) } : record));
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
}
