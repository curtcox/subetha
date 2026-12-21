// SubEtha client: publish / subscribe over whatever works. Dependency-free; runs in browsers,
// Node ≥ 18, Deno, Bun, and Workers.
import { type Envelope } from "./protocol/index.ts";
import { SubEthaControl } from "./client-control.ts";

export { type TokenProvider, type PushRegistration, type ClientOptions, type DbaHeaders, type KeyUnwrapper, type KeyWrapper, type PublishOptions, type Estimate, type SubscribeOptions, type Subscription, type DeviceSigner, webCryptoSigner, signRequest, enrollmentProof, type TopicName, SubEthaError } from "./client-base.ts";

export class SubEtha extends SubEthaControl {
  /**
   * The SubEtha envelope in a push's data, as sent (maybe trimmed, maybe encrypted), or null if
   * it isn't a SubEtha push. Takes FCM data (`subetha` as a JSON string), an APNs payload
   * (`subetha` as an object; in Expo, `notification.request.content.data`), or a Web Push
   * payload (the envelope itself).
   */
  static pushEnvelope(data: unknown): Envelope | null {
    if (!data || typeof data !== "object") return null;
    let raw: unknown = "subetha" in data ? (data as { subetha: unknown }).subetha : data;
    if (typeof raw === "string") { try { raw = JSON.parse(raw); } catch { return null; } }
    return raw && typeof raw === "object" && typeof (raw as Envelope).topic === "string" ? (raw as Envelope) : null;
  }

  /**
   * The whole message behind a push: `pushEnvelope(data)`, fetched in full when the push was
   * trimmed (`truncated: true`) or encrypted, and decrypted with `topicKeys`. Null if it isn't a
   * SubEtha push. Ack it with `ack(topic, id, "apns")` (or "fcm", "webpush") once seen.
   */
  async pushMessage(data: unknown): Promise<Envelope | null> {
    const m = SubEtha.pushEnvelope(data);
    if (!m) return null;
    if ((m.truncated || m.enc) && m.id) {
      const full = await this.fetchMessage(m.topic, m.id);
      if (full) return full;
    }
    return this.receive(m);
  }
}
