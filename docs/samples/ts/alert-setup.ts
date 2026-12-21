// Set up alerts from code with a devicebasedauth.org device credential: topic policy, dead-letter
// topic, endpoint, escalation subscription, a DBA-gate-approved sealed publish token, and trace
// inspection (executed in CI against the Worker).
import { SubEtha, generateSealingKey, openSealed } from "@subetha/sdk";
import type { SampleContext } from "./_context.ts";

export async function run({ baseUrl, topic, dba, fetch = globalThis.fetch }: SampleContext) {
  // #region snippet
  const alertTopic = `${topic}_alerts`;
  const dlqTopic = `${topic}_alerts_dlq`;
  const se = new SubEtha({ baseUrl, dba, fetch });

  // 1. Create the dead-letter topic and configure alert routing policy (subetha:topics:setup).
  await se.configureTopic(dlqTopic, { retention_s: 86_400 });
  await se.configureTopic(alertTopic, {
    retention_s: 86_400,
    min_priority: { sms: 4, voice: 5 },
    dead_letter: dlqTopic,
    dead_letter_on: ["failed", "unacknowledged"],
    quiet_hours: { start: "22:00", end: "07:00", tz: "UTC" },
  });

  // 2. Add a destination bound to the topic and an escalation subscription (subetha:routing:write;
  //    each new routing destination asks devicebasedauth.org online).
  const ep = await se.createEndpoint({
    kind: "webhook",
    address: "https://hooks.example.com/alerts",
    name: "Pager webhook",
    topics: [alertTopic],
  });
  const sub = await se.createSubscription({
    topic: alertTopic,
    endpoint_id: ep.id as string,
    after_s: 60,
    min_priority: 4,
  });

  // 3. Mint a scoped, daily-capped publish token sealed to an ephemeral P-256 key (subetha:tokens:write;
  //    requires owner gate approval at DBA). Unseal locally so no log or transcript holds the secret.
  const seal = await generateSealingKey();
  const created = await se.createToken({
    name: "ci-alerts",
    scopes: [`publish:${alertTopic}`],
    daily_cap_usd: 0.5,
    expires_in_s: 1800,
    seal_to: seal.publicJwk,
  });
  const ciToken = await openSealed(seal.privateJwk, created.sealed_token!);

  // 4. Publish an alert with the new CI token and inspect its delivery trace as the DBA device.
  const sender = new SubEtha({ baseUrl, token: ciToken, fetch });
  const msg = await sender.publish(alertTopic, "Disk 95% full", { priority: 5 });
  const trace = await se.trace(alertTopic, msg.id!);
  // #endregion snippet
  return { ep, sub, tokenId: created.id, ciToken, msg, trace };
}
