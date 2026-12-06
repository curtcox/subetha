import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module served as-is to the console
import { deleteEffects, missingForwardTarget, routingCell, topicLinks } from "../public/console/routing.js";

const topics = [
  { name: "@me/orders", policy: { dead_letter: "@me/dlq" } },
  { name: "@me/billing", policy: { dead_letter: "@me/dlq" } },
  { name: "@me/all", policy: {} },
  { name: "@me/dlq", policy: {} },
];
const endpoints = [
  { id: "ep_all", kind: "topic", address: "@me/all" },
  { id: "ep_hook", kind: "webhook", address: "https://example.com/h" },
];
const subscriptions = [
  { id: "s1", topic: "@me/orders", endpoint_id: "ep_all", paused: false },
  { id: "s2", topic: "@me/billing", endpoint_id: "ep_all", paused: true },
  { id: "s3", topic: "@me/orders", endpoint_id: "ep_hook", paused: false },
];

describe("topic routing", () => {
  const links = topicLinks(topics, endpoints, subscriptions);

  it("links forwards and dead-letter topics both ways, ignoring other endpoints", () => {
    expect(links.get("@me/orders")).toEqual({ forwardsTo: [{ topic: "@me/all", paused: false }], fedBy: [], deadLettersTo: "@me/dlq", deadLettersFrom: [] });
    expect(links.get("@me/all")!.fedBy).toEqual([{ topic: "@me/orders", paused: false }, { topic: "@me/billing", paused: true }]);
    expect(links.get("@me/dlq")!.deadLettersFrom).toEqual(["@me/orders", "@me/billing"]);
  });

  it("renders a routing cell with paused forwards marked, and a dash when there's nothing", () => {
    const all = routingCell("@me/all", links);
    expect(all).toContain("fed by <code>@me/orders</code>, <code>@me/billing</code> <span class=\"bad\">paused</span>");
    expect(routingCell("@me/orders", links)).toContain("forwards to <code>@me/all</code><br>dead letters to <code>@me/dlq</code>");
    expect(routingCell("@me/nothing", topicLinks([{ name: "@me/nothing", policy: {} }], [], []))).toContain("—");
  });

  it("lists what deleting a topic affects", () => {
    expect(deleteEffects("@me/all", links)).toEqual(["Forwards into it from @me/orders will be paused."]);
    expect(deleteEffects("@me/dlq", links)).toEqual(["@me/orders, @me/billing use it as a dead-letter topic: those dead letters will fail until you pick another."]);
    expect(deleteEffects("@me/orders", links)).toEqual(["Its forwards to @me/all will be removed."]);
  });

  it("spots a topic endpoint whose target is gone", () => {
    const names = new Set(topics.map((t) => t.name));
    expect(missingForwardTarget({ kind: "topic", address: "@me/all" }, names)).toBe(false);
    expect(missingForwardTarget({ kind: "topic", address: "@me/deleted" }, names)).toBe(true);
    expect(missingForwardTarget({ kind: "webhook", address: "@me/deleted" }, names)).toBe(false);
  });

  it("escapes topic names", () => {
    const evil = topicLinks([{ name: "<b>x", policy: { dead_letter: "<script>" } }], [], []);
    expect(routingCell("<b>x", evil)).not.toContain("<script>");
  });
});
