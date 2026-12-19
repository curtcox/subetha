import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { generateKeyPairSync } from "node:crypto";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  // A throwaway RSA key standing in for Clerk's signing key.
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pub = { ...publicKey.export({ format: "jwk" }), kid: "test-kid", alg: "RS256", use: "sig" };
  // A throwaway P-256 key standing in for devicebasedauth.org's issuer key (test/dba.ts).
  const dba = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const dbaPublic = { ...dba.publicKey.export({ format: "jwk" }), kid: "dba-test", alg: "ES256", use: "sig" };
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          // Tests drive the delivery consumer directly (processJob), so nothing may consume the
          // queue in the background: a consumer racing a test settles or releases reservations
          // and records delivery events mid-assertion. These options are merged key by key over
          // wrangler.jsonc's, so `queueConsumers: {}` can't remove its consumer; instead DELIVERY
          // sends to a queue that no Worker consumes.
          queueProducers: { DELIVERY: { queueName: "subetha-delivery-test-unconsumed" } },
          bindings: {
            TEST_MIGRATIONS: migrations,
            ENVIRONMENT: "local",
            // Existing rent tests use the old daily cadence; test/rent-period.test.ts covers weekly.
            RENT_PERIOD_DAYS: "1",
            DEV_BOOTSTRAP_SECRET: "test-secret",
            // Chat policy: the operator's token, and no caching so a kill switch is seen at once.
            CHAT_OPERATOR_TOKEN: "operator-test",
            CHAT_POLICY_TTL_S: "0",
            // Abuse limits (src/chat/limits.ts): scripted tests post in bursts; bots keep the defaults.
            CHAT_RATE_BURST: "200",
            CLERK_ISSUER: "https://clerk.test",
            CLERK_JWKS: JSON.stringify({ keys: [pub] }),
            CLERK_WEBHOOK_SECRET: "whsec_dGVzdC1jbGVyay13ZWJob29rLXNlY3JldA==",
            OAUTH_CLIENT_ID: "subetha-rs",
            OAUTH_CLIENT_SECRET: "rs-secret",
            SES_ACCESS_KEY_ID: "AKIDEXAMPLE",
            SES_SECRET_ACCESS_KEY: "secret",
            TWILIO_ACCOUNT_SID: "ACtest",
            TWILIO_AUTH_TOKEN: "twilio-token",
            TWILIO_FROM: "+15005550006",
            TWILIO_WHATSAPP_FROM: "whatsapp:+14155238886",
            SLACK_SIGNING_SECRET: "slack-secret",
            TEST_CLERK_PRIVATE_JWK: JSON.stringify(privateKey.export({ format: "jwk" })),
            DBA_ISSUER: "https://dba.test",
            DBA_JWKS: JSON.stringify({ keys: [dbaPublic] }),
            DBA_STATUS_TTL: "0",
            TEST_DBA_PRIVATE_JWK: JSON.stringify(dba.privateKey.export({ format: "jwk" })),
            // The chat scale test's size (vitest.scale.config.ts).
            SCALE_MESSAGES: process.env.CHAT_SCALE_MESSAGES ?? "1000000",
            // The chat load test's busy channel (test-scale/chat-load.scale.ts).
            LOAD_MEMBERS: process.env.CHAT_LOAD_MEMBERS ?? "100",
            LOAD_SUBSCRIBERS: process.env.CHAT_LOAD_SUBSCRIBERS ?? "50",
            LOAD_MESSAGES: process.env.CHAT_LOAD_MESSAGES ?? "10",
            LOAD_RATE: process.env.CHAT_LOAD_RATE ?? "25",
            // Search across workspaces (test-scale/chat-fanout.scale.ts); empty means its defaults.
            FANOUT_WORKSPACES: process.env.CHAT_FANOUT_WORKSPACES ?? "",
            FANOUT_DOCS: process.env.CHAT_FANOUT_DOCS ?? "",
          },
        },
      }),
    ],
    // Some tests make dozens of requests in turn; a slow CI runner takes over the default 5 s.
    test: { setupFiles: ["./test/setup.ts"], testTimeout: 20_000 },
  };
});
