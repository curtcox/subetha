// The Tokens tab.
import { $, all, errorText, listOf, load, transportsOf, usd, when } from "./dom.js";
import { esc } from "./html.js";
import { client } from "./state.js";
import { onTab } from "./tabs.js";

async function loadTokens() {
  const { tokens } = await client().listTokens();
  /** @param {any} t */
  const capsOf = (t) => [
    t.daily_cap_micros != null ? `${usd(t.daily_cap_micros)}/day` : "",
    t.total_cap_micros != null ? `${usd(t.total_cap_micros)} total` : "",
    t.transports?.length ? `allow: ${t.transports.join(",")}` : "",
    t.deny_transports?.length ? `deny: ${t.deny_transports.join(",")}` : "",
    t.origins?.length ? `origins: ${t.origins.join(",")}` : "",
    t.ips?.length ? `ips: ${t.ips.join(",")}` : "",
  ].filter(Boolean).join(" · ");
  /** @param {any} t */
  const statusOf = (t) => t.revoked_at ? '<span class="bad">revoked</span>' : (t.expires_at && t.expires_at < Date.now() ? '<span class="bad">expired</span>' : '<span class="ok">active</span>');
  const mine = load("subetha.token")?.split("_")[1];
  $("tokenRows").innerHTML = tokens.map((/** @type {any} */ t) => `<tr><td>${esc(t.name || t.id)}${t.id === mine ? " <b>(this browser)</b>" : ""}</td><td><code>${esc(t.scopes.join(" "))}</code></td><td>${esc(capsOf(t))}</td><td>${esc(t.expires_at ? when(t.expires_at) : "never")}</td><td>${statusOf(t)}</td><td>${t.revoked_at ? "" : `<button class="secondary" data-revoke="${esc(t.id)}">Revoke</button>`}</td></tr>`).join("") || `<tr><td colspan="6" class="muted">No API tokens yet.</td></tr>`;
  all("[data-revoke]").forEach((b) => b.onclick = async () => { await client().revokeToken(b.dataset.revoke); loadTokens(); });
}
$("tokCreate").onclick = async () => {
  const out = $("tokOut"); out.hidden = false;
  try {
    const expHours = $("tokExpires").value.trim();
    const t = await client().createToken({
      name: $("tokName").value || undefined,
      scopes: listOf($("tokScopes").value),
      daily_cap_usd: $("tokDaily").value ? Number($("tokDaily").value) : undefined,
      total_cap_usd: $("tokTotal").value ? Number($("tokTotal").value) : undefined,
      expires_in_s: expHours ? Math.round(Number(expHours) * 3600) : undefined,
      transports: $("tokTransports").value ? transportsOf($("tokTransports").value) : undefined,
      deny_transports: $("tokDenyTransports").value ? transportsOf($("tokDenyTransports").value) : undefined,
      origins: $("tokOrigins").value ? listOf($("tokOrigins").value) : undefined,
      ips: $("tokIps").value ? listOf($("tokIps").value) : undefined,
    });
    const topicHint = t.scopes[0]?.includes(":") ? t.scopes[0].split(":").slice(1).join(":").replace(/\*$/, "test") : "<topic>";
    const origins = listOf($("tokOrigins").value);
    let sdkScript = `<script src="${location.origin}/sdk.js"></script>`;
    if (origins.length) {
      try {
        const mf = await fetch("/sdk/manifest.json").then((r) => (r.ok ? r.json() : null));
        const cur = mf?.versions?.[mf.latest]?.sdk;
        if (cur?.path && cur?.integrity) {
          sdkScript = `<script src="${location.origin}${cur.path}" integrity="${cur.integrity}" crossorigin="anonymous"></script>`;
        }
      } catch { /* fall back to unversioned /sdk.js */ }
    }
    const embed = origins.length
      ? `\n\nWeb embed (publishable token for ${origins.join(", ")}):\n${sdkScript}\n<${t.scopes[0]?.startsWith("subscribe:") ? "subetha-feed" : "subetha-send"} topic="${topicHint}" token="${t.token}"></${t.scopes[0]?.startsWith("subscribe:") ? "subetha-feed" : "subetha-send"}>`
      : "";
    const sdkJs = `\n\nJavaScript:\nimport { SubEtha } from "@subetha/sdk";\nconst se = new SubEtha({ baseUrl: ${JSON.stringify(location.origin)}, token: ${JSON.stringify(t.token)} });\nawait se.publish(${JSON.stringify(topicHint)}, "hi");`;
    out.textContent = `${t.token}\n\nShown once. Example:\ncurl -H "Authorization: Bearer ${t.token}" -d hi ${location.origin}/${topicHint}${sdkJs}${embed}`;
    loadTokens();
  } catch (e) { out.textContent = errorText(e); }
};

onTab("tokens", loadTokens);
