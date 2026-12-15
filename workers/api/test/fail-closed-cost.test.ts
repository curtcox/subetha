import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { thumbnail } from "../src/chat/media.ts";
import { ApiError } from "../src/errors.ts";
import { planDeliveries } from "../src/routing.ts";
import type { Env } from "../src/types.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";

const PRICES = prices as unknown as PriceTable;

describe("fail-closed on cost outside telephony (^fail-closed-cost, PRINCIPLES.md §4.3.2)", () => {
  it("reserves BEFORE calling Cloudflare Images in thumbnail(), never invoking Images when unfunded, and releases on transform error", async () => {
    const store = new Map<string, Uint8Array>();
    store.set("att/img1", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    let imageCalls = 0;
    let shouldFailTransform = false;

    const fakeEnv = {
      FILES: {
        get: async (k: string) => {
          const b = store.get(k);
          if (!b) return null;
          return { body: new ReadableStream({ start(c) { c.enqueue(b); c.close(); } }), size: b.byteLength };
        },
        put: async (k: string, b: Uint8Array) => { store.set(k, b); },
      },
      IMAGES: {
        input: () => {
          imageCalls++;
          return {
            transform: () => ({
              output: async () => {
                if (shouldFailTransform) throw new Error("corrupt image");
                return { response: () => new Response(new Uint8Array([1, 2, 3])) };
              },
            }),
          };
        },
      },
    } as unknown as Env;

    // 1. Unfunded: reserve() throws 402 -> env.IMAGES must NOT be called.
    await expect(
      thumbnail(fakeEnv, "img1", "image/png", 320, async () => {
        throw new ApiError("insufficient_balance", "no balance");
      }),
    ).rejects.toThrow("no balance");
    expect(imageCalls).toBe(0);
    expect(store.has("thumb/img1/320")).toBe(false);

    // 2. Transform fails after reserve: hold is released, not settled.
    shouldFailTransform = true;
    let settled = 0;
    let released = 0;
    const failed = await thumbnail(fakeEnv, "img1", "image/png", 320, async () => ({
      settle: async () => { settled++; },
      release: async () => { released++; },
    }));
    expect(failed).toBeNull();
    expect(imageCalls).toBe(1);
    expect(settled).toBe(0);
    expect(released).toBe(1);
    expect(store.has("thumb/img1/320")).toBe(false);

    // 3. Transform succeeds: hold is settled and cached; subsequent call uses cache without reserve/Images.
    shouldFailTransform = false;
    const ok = await thumbnail(fakeEnv, "img1", "image/png", 320, async () => ({
      settle: async () => { settled++; },
      release: async () => { released++; },
    }));
    expect(ok).not.toBeNull();
    expect(imageCalls).toBe(2);
    expect(settled).toBe(1);
    expect(released).toBe(1);

    let reserveCalls = 0;
    const cached = await thumbnail(fakeEnv, "img1", "image/png", 320, async () => {
      reserveCalls++;
      return { settle: async () => {}, release: async () => {} };
    });
    expect(cached).not.toBeNull();
    expect(reserveCalls).toBe(0);
    expect(imageCalls).toBe(2);
  });

  it("drops non-edge transports whose SKU is missing from the price table instead of pricing them at 0", () => {
    const strippedSkus = { ...PRICES.skus };
    delete strippedSkus.deliver_webhook;
    delete strippedSkus.deliver_live;
    const brokenPrices: PriceTable = { ...PRICES, skus: strippedSkus };

    const plan = planDeliveries({
      liveSubscribers: [{ id: "live1", transport: "ws" }],
      queued: [
        { id: "sub_wh", endpoint: "end_1", transport: "webhook", after_s: 0 },
        { id: "sub_ble", endpoint: "end_2", transport: "ble", after_s: 0 },
      ],
      mode: "any",
      priority: 3,
      allowLists: [],
      denyLists: [],
      policy: {},
      maxCostMicros: null,
      prices: brokenPrices,
      tier: "standard",
      nowMs: Date.now(),
    });

    // Edge transport (ble) stays free; unmapped ws and webhook are dropped, never priced at 0.
    expect(plan.deliveries.map((d) => ({ sub: d.subscriber, cost: d.cost_micros }))).toEqual([
      { sub: "sub_ble", cost: 0 },
    ]);
    expect(plan.dropped).toEqual([
      { subscriber: "live1", transport: "ws", reason: "transport price unknown" },
      { subscriber: "sub_wh", transport: "webhook", reason: "transport price unknown" },
    ]);
  });

  it("rejects unfunded attachment publishes BEFORE writing bytes to R2", async () => {
    const a = await bootstrap("nofundsatt", 0);
    const files = (env as unknown as Env).FILES!;
    const before = await files.list({ prefix: "att/" });
    const beforeKeys = new Set(before.objects.map((o) => o.key));

    const r = await SELF.fetch(`${BASE}/@nofundsatt/x`, {
      method: "PUT",
      body: new Uint8Array(1024).fill(9),
      headers: auth(a.token, { "X-Filename": "unfunded.bin" }),
    });
    expect(r.status).toBe(402);

    const after = await files.list({ prefix: "att/" });
    const added = after.objects.filter((o) => !beforeKeys.has(o.key));
    expect(added).toHaveLength(0);
  });
});
