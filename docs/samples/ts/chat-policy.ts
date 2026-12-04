// SubEtha Chat policies with the TypeScript SDK: what the relay allows, a channel that forbids
// @channel, the relay refusing it whatever the client, a member opting in to paid escalation,
// a message that narrows its own mechanisms, and the audit trail.
import { SubEtha, SubEthaError } from "@subetha/sdk";
import { ChatClient } from "@subetha/sdk/chat";
import type { SampleContext } from "./_context.ts";

export async function run({ baseUrl, token, topic, fetch }: SampleContext) {
  const me = topic.slice(1, topic.indexOf("/")); // your handle, e.g. "acme"
  const se = new SubEtha({ baseUrl, token, fetch });
  // #region snippet
  const chat = new ChatClient(se);
  await chat.createWorkspace({ name: "Acme" });
  await chat.createChannel(me, { name: "announcements" });

  // The relay's layer: which mechanisms exist and what the operator allows.
  const { mechanisms } = await chat.mechanisms();

  // No @channel in #announcements: forbid means no message, bot or API can turn it back on.
  await chat.setPolicy(me, { mention_channel: "forbid" }, "announcements");
  let refused = "";
  try {
    await chat.post(me, { channel: "announcements" }, "@channel lunch is here");
  } catch (e) {
    if (e instanceof SubEthaError && e.code === "mechanism_off") refused = e.message;
  }

  // Paid escalation (SMS, calls, WhatsApp) is off by default. The workspace turns it on;
  // each member then opts in for themselves (whoever turns it on is opted in).
  await chat.setPolicy(me, { paid_escalation: "allow" });
  const paid = (await chat.policy(me)).mechanisms.find((m) => m.id === "paid_escalation")!;

  // A message can narrow what applies to it, never widen it: no link preview for this one.
  await chat.post(me, { channel: "general" }, "Draft: https://example.com/secret", { deny: ["link_unfurl"] });

  // Who changed what, newest first (admins).
  const { entries } = await chat.policyAudit(me);
  // #endregion snippet
  return { mechanisms, refused, paid, entries };
}
