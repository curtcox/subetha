// A phone app and push: register the device's token at launch, then turn each notification into
// the whole message (fetched when the push was trimmed) and ack it so escalation stops. The same
// calls exist in the Swift, Kotlin and Flutter SDKs (registerPush, pushMessage, ack).
import { SubEtha } from "@subetha/sdk";
import type { SampleContext } from "./_context.ts";

export async function run({ baseUrl, token, topic, fetch }: SampleContext) {
  const se = new SubEtha({ baseUrl, token, fetch });
  // In the app this is the FCM registration token (or, on iOS, the APNs device token in hex).
  const deviceToken = `fcm-sample-token_${"x".repeat(140)}`;
  await se.publish(topic, "hello"); // the topic exists once it has a message (or a policy)
  // #region register
  // At every launch, and whenever the token changes:
  const { endpointId } = await se.registerPush("fcm", deviceToken, [topic]);
  // #endregion register
  const sent = await se.publish(topic, `Front door opened. ${"Camera notes. ".repeat(150)}`, { title: "Door", priority: 4 });
  // What FCM hands the app: the envelope in data.subetha, trimmed to fit (truncated: true).
  const data = { subetha: JSON.stringify({ id: sent.id, topic, title: "Door", message: "Front door opened. Camera…", priority: 4, truncated: true }) };
  // #region snippet
  // When a notification arrives or is opened (data: FCM's data, APNs' userInfo, or a Web Push payload):
  const m = await se.pushMessage(data); // the whole message, fetched if the push was trimmed
  if (m?.id) {
    console.log(m.title, m.message);
    await se.ack(m.topic, m.id, "fcm"); // stops escalation
  }
  // #endregion snippet
  return { endpointId, message: m, sent };
}
