// SubEtha client, part of the SubEtha class (client.ts). Publishing: envelopes, messages, files and estimates.
import { encryptEnvelope, ulid, type Envelope } from "./protocol/index.ts";
import { type PublishOptions, type Estimate, SubEthaError, topicPath, SubEthaBase } from "./client-base.ts";

/** Publishing: envelopes, messages, files and estimates. */
export class SubEthaPublisher extends SubEthaBase {
  /** Build the envelope that publish() would send (signed/encrypted as configured). */
  async buildEnvelope(topic: string, message: string, o: PublishOptions = {}): Promise<Envelope> {
    let env: Envelope = { topic, message };
    if (o.title !== undefined) env.title = o.title;
    if (o.priority !== undefined && o.priority !== 3) env.priority = o.priority;
    if (o.tags?.length) env.tags = o.tags;
    if (o.click) env.click = o.click;
    if (o.icon) env.icon = o.icon;
    if (o.actions) env.actions = o.actions;
    if (o.attachment) env.attachment = o.attachment;
    if (o.contentType) env.content_type = o.contentType;
    if (o.expires) env.expires = o.expires;
    if (o.hops !== undefined) env.hops = o.hops;
    if (o.route) {
      env.route = {};
      if (o.route.mode) env.route.mode = o.route.mode;
      if (o.route.maxCostUsd !== undefined) env.route.max_cost_usd_micros = Math.floor(o.route.maxCostUsd * 1e6);
      if (o.route.deny) env.route.deny = o.route.deny;
      if (o.route.allow) env.route.allow = o.route.allow;
      if (o.route.deadlineS) env.route.deadline_s = o.route.deadlineS;
    }
    const tk = this.topicKeys[topic];
    const sign = o.sign ?? !!this.signer;
    const encrypt = o.encrypt ?? !!tk;
    if (sign || encrypt) {
      env.id = ulid();
      env.time = Math.floor(Date.now() / 1000);
    }
    if (encrypt) {
      if (!tk) throw new Error(`no E2EE key for ${topic}`);
      env = await encryptEnvelope(env, tk.key, tk.kid);
    }
    if (sign) {
      if (!this.signer) throw new Error("sign requested but no deviceKey or signer configured");
      env = await this.signer.signEnvelope(env);
    }
    return env;
  }

  /** Publish a message. Returns the stored envelope (as the relay saw it). */
  async publish(topic: string, message: string, o: PublishOptions = {}): Promise<Envelope> {
    const env = await this.buildEnvelope(topic, message, o);
    return this.request<Envelope>("POST", "/", env, o.idempotencyKey ? { "idempotency-key": o.idempotencyKey } : {});
  }

  /**
   * Publish an envelope exactly as given: one built elsewhere, or received over an edge link and
   * forwarded (signatures and E2EE stay intact; the relay drops it as a duplicate by id).
   */
  async publishEnvelope(env: Envelope, o: { idempotencyKey?: string } = {}): Promise<Envelope> {
    const { event: _event, ...rest } = env;
    return this.request<Envelope>("POST", "/", rest, o.idempotencyKey ? { "idempotency-key": o.idempotencyKey } : {});
  }

  /** Dry run: route plan and cost estimate, nothing delivered (charged as one API request). */
  async estimate(topic: string, message: string, o: PublishOptions = {}): Promise<Estimate> {
    const env = await this.buildEnvelope(topic, message, o);
    return this.request<Estimate>("POST", "/", env, { "x-dry-run": "1" });
  }

  private async fileHeaders(file: { name: string; type?: string }, o: PublishOptions & { message?: string } = {}, extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const h: Record<string, string> = { "content-type": file.type || "application/octet-stream", "x-filename": file.name, ...extra };
    if (o.message) h["x-message"] = o.message;
    if (o.title) h["x-title"] = o.title;
    if (o.priority !== undefined && o.priority !== 3) h["x-priority"] = String(o.priority);
    if (o.tags?.length) h["x-tags"] = o.tags.join(",");
    if (o.click) h["x-click"] = o.click;
    if (o.icon) h["x-icon"] = o.icon;
    if (o.actions?.length) h["x-actions"] = JSON.stringify(o.actions);
    if (o.contentType === "text/markdown") h["x-markdown"] = "1";
    if (o.expires) h["x-expires"] = String(o.expires);
    if (o.route?.mode) h["x-route-mode"] = o.route.mode;
    if (o.route?.maxCostUsd !== undefined) h["x-max-cost"] = String(o.route.maxCostUsd);
    if (o.route?.deny?.length) h["x-deny"] = o.route.deny.join(",");
    if (o.route?.allow?.length) h["x-allow"] = o.route.allow.join(",");
    if (o.route?.deadlineS) h["x-deadline"] = String(o.route.deadlineS);
    if (o.idempotencyKey) h["idempotency-key"] = o.idempotencyKey;
    return this.headers(h);
  }

  /** Publish a message with a file attachment uploaded to R2 (PUT /<topic> with X-Filename). */
  async publishFile(topic: string, file: { name: string; bytes: Uint8Array; type?: string }, o: PublishOptions & { message?: string } = {}): Promise<Envelope> {
    const r = await this.f(`${this.baseUrl}/${topicPath(topic)}`, {
      method: "PUT",
      headers: await this.fileHeaders(file, o),
      body: file.bytes as BodyInit,
    });
    const text = await r.text();
    const data = text ? (() => { try { return JSON.parse(text); } catch { return { message: text }; } })() : {};
    if (!r.ok) throw new SubEthaError(r.status, data);
    return data as Envelope;
  }

  /** Dry run for a file-attachment publish (includes upload + storage + MMS pricing if applicable). */
  async estimateFile(topic: string, file: { name: string; bytes: Uint8Array; type?: string }, o: PublishOptions & { message?: string } = {}): Promise<Estimate> {
    const r = await this.f(`${this.baseUrl}/${topicPath(topic)}`, {
      method: "PUT",
      headers: await this.fileHeaders(file, o, { "x-dry-run": "1" }),
      body: file.bytes as BodyInit,
    });
    const text = await r.text();
    const data = text ? (() => { try { return JSON.parse(text); } catch { return { message: text }; } })() : {};
    if (!r.ok) throw new SubEthaError(r.status, data);
    return data as Estimate;
  }
}
