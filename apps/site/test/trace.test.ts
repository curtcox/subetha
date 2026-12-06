import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module served as-is to the console
import { renderTrace } from "../public/console/trace.js";

describe("trace viewer", () => {
  it("renders summary, cost breakdown, delivery plan, dropped steps, events, and raw JSON", () => {
    const html: string = renderTrace({
      id: "01JD0000000000000000000001",
      published: 1763750000000,
      publisher: "token:tok_1",
      cost_micros: { publish: 6, live: 2, queued: 15000, retention_nanos: 500 },
      plan: [
        { subscriber: "c_1", transport: "ws", sku: "deliver_live", cost_micros: 2, after_s: 0 },
        { subscriber: "sub_sms", transport: "sms", sku: "deliver_sms_us", cost_micros: 15000, after_s: 60 },
      ],
      dropped: [{ subscriber: "sub_voice", transport: "voice", reason: "quiet hours" }],
      events: [{ at: 1763750061000, sub: "sub_sms", transport: "sms", result: "skipped_acked" }],
      ack: { time: 1763750005000, via: "ws" },
    });
    expect(html).toContain("01JD0000000000000000000001");
    expect(html).toContain("token:tok_1");
    expect(html).toContain("acked");
    expect(html).toContain("deliver_sms_us");
    expect(html).toContain("after 60s if unacked");
    expect(html).toContain("quiet hours");
    expect(html).toContain("skipped_acked");
    expect(html).toContain("$0.015009"); // 6 + 2 + 15000 + ceil(500/1000) = 15009
    expect(html).toContain("Raw JSON");
  });

  it("handles traces with no subscribers and escapes HTML in fields", () => {
    const html: string = renderTrace({
      id: "01JD0000000000000000000002",
      published: 1763750000000,
      publisher: "<script>alert(1)</script>",
      cost_micros: { publish: 6, live: 0, queued: 0, retention_nanos: 0 },
      plan: [],
      dropped: [],
      ack: null,
    });
    expect(html).toContain("not acked");
    expect(html).toContain("No subscribers matched");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });

  it("shows the delivery state, forwards, dead letters and a Redeliver button on the last failure", () => {
    const html: string = renderTrace({
      id: "01JD0000000000000000000003",
      published: 1763750000000,
      publisher: "acct_1",
      cost_micros: { publish: 0, live: 0, queued: 10, retention_nanos: 0 },
      forwarded: { from: "@me/orders", depth: 1 },
      delivery: { state: "undelivered" },
      plan: [{ subscriber: "sub_hook", transport: "webhook", sku: "deliver_webhook", cost_micros: 5, after_s: 0 }],
      events: [
        { at: 1, sub: "sub_fwd", transport: "topic", result: "delivered", detail: { topic: "@me/all", depth: 2, duplicate: true } },
        { at: 2, sub: "sub_hook", transport: "webhook", result: "failed", error: "HTTP 410" },
        { at: 3, sub: "sub_hook", result: "dead-lettered", topic: "@me/dlq", message: "01JD0000000000000000000009" },
        { at: 4, sub: "sub_hook", transport: "webhook", result: "redelivery queued" },
      ],
    });
    expect(html).toContain('class="bad" title="every step ran and none reached anyone">undelivered');
    expect(html).toContain("Forwarded from <code>@me/orders</code> (forward 1 of 4)");
    expect(html).toContain('data-trace-topic="@me/orders" data-trace-id="01JD0000000000000000000003"');
    expect(html).toContain("→ <code>@me/all</code> (forward 2 of 4) · already there");
    expect(html).toContain('data-trace-topic="@me/dlq" data-trace-id="01JD0000000000000000000009"');
    // Notes aren't failures; the failure is.
    expect(html).toContain('<td class="">dead-lettered</td>');
    expect(html).toContain('<td class="">redelivery queued</td>');
    expect(html).toContain('<td class="bad">failed</td>');
    // One Redeliver button for sub_hook, on its last failure (the dead-lettered row).
    expect(html.match(/data-redeliver="sub_hook"/g)).toHaveLength(1);
    expect(html).not.toContain('data-redeliver="sub_fwd"');
  });

  it("offers no Redeliver once a later attempt delivered", () => {
    const html: string = renderTrace({
      id: "01JD0000000000000000000004", published: 1, cost_micros: {}, plan: [],
      events: [
        { at: 1, sub: "sub_hook", transport: "webhook", result: "failed" },
        { at: 2, sub: "sub_hook", transport: "webhook", result: "delivered" },
      ],
    });
    expect(html).not.toContain("data-redeliver");
  });
});
