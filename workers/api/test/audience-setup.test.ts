import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { app } from "../src/app.ts";
import { DBA_CATALOG } from "../src/audience-setup.ts";
import { DBA_ACTIONS } from "../src/dba.ts";
import type { Env } from "../src/types.ts";

const path = "/.well-known/dba-audience.json";
const read = (origin: string, vars: Partial<Env> = {}) =>
  app.request(origin + path, {}, { ...env, ENVIRONMENT: "production", BASE_URL: "https://subetha.us", DBA_AUDIENCE_ACCOUNTS: "acct_a, acct_b", ...vars } as Env);

it("publishes the audience devicebasedauth.org registers subetha.us from", async () => {
  const response = await read("https://subetha.us");
  expect(response.status).toBe(200);
  const file = await response.json<{ audience: { redirect_uris: string[] } }>();
  expect(file).toMatchObject({
    format: "dba-audience/1", hostname: "subetha.us", accounts: ["acct_a", "acct_b"],
    audience: { namespace: "subetha", revocation_webhook: "https://subetha.us/v1/dba/events" }
  });
  expect(file.audience.redirect_uris).toContain("https://subetha.us/auth/dba/callback");
  expect(Object.keys(DBA_CATALOG).sort()).toEqual(["session", ...DBA_ACTIONS].sort());
  expect(await (await read("https://subetha.us", { DBA_AUDIENCE_ACCOUNTS: undefined })).json()).toMatchObject({ accounts: [] });
});

it("offers only the host whose credentials it accepts", async () => {
  expect((await read("https://mcp.subetha.us")).status).toBe(404);
  expect((await read("https://staging.subetha.us", { ENVIRONMENT: "staging", BASE_URL: "https://staging.subetha.us" })).status).toBe(404);
  expect(await (await read("http://localhost:8787", { ENVIRONMENT: "local", BASE_URL: "http://localhost:8787" })).json()).toMatchObject({ hostname: "localhost:8787" });
});
