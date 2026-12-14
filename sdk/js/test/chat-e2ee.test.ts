import { describe, expect, it } from "vitest";
import {
  computeKeyLogHash,
  decryptAttachment,
  deviceFingerprint,
  encryptAttachment,
  KEY_LOG_GENESIS,
  roomFingerprint,
  verifyKeyLog,
  type KeyLogEntry,
} from "../src/chat/e2ee.ts";

describe("chat E2EE helpers (^chat-e2ee)", () => {
  it("encrypts and decrypts attachments with integrity verification", async () => {
    const plain = new TextEncoder().encode("top-secret-budget-spreadsheet");
    const { ciphertext, enc } = await encryptAttachment(plain, { name: "budget.csv", type: "text/csv" });
    expect(enc.alg).toBe("aes-256-gcm");
    expect(enc.name).toBe("budget.csv");
    expect(enc.type).toBe("text/csv");
    expect(enc.size).toBe(plain.length);
    expect(new TextDecoder().decode(ciphertext)).not.toContain("top-secret");

    const opened = await decryptAttachment(ciphertext, enc);
    expect(opened).not.toBeNull();
    expect(new TextDecoder().decode(opened!)).toBe("top-secret-budget-spreadsheet");

    // Tampered ciphertext is rejected
    const badCt = ciphertext.slice();
    badCt[0] = (badCt[0] ?? 0) ^ 0xff;
    expect(await decryptAttachment(badCt, enc)).toBeNull();

    // Tampered sha256 digest is rejected
    expect(await decryptAttachment(ciphertext, { ...enc, sha256: "0".repeat(64) })).toBeNull();
  });

  it("derives deterministic safety numbers and order-independent room fingerprints", async () => {
    const fp1 = await deviceFingerprint("dev_ed25519_alice");
    const fp2 = await deviceFingerprint("dev_ed25519_alice");
    const fpBob = await deviceFingerprint("dev_ed25519_bob");
    expect(fp1).toEqual(fp2);
    expect(fp1.safetyNumber).toMatch(/^\d{5}( \d{5}){5}$/);
    expect(fp1.hex).toMatch(/^[0-9a-f]{8}$/);
    expect(fp1.safetyNumber).not.toBe(fpBob.safetyNumber);

    const roomA = await roomFingerprint(["dev_a", "dev_b", "dev_a"]);
    const roomB = await roomFingerprint(["dev_b", "dev_a"]);
    const roomC = await roomFingerprint(["dev_a", "dev_b", "dev_eve"]);
    expect(roomA).toEqual(roomB);
    expect(roomA.safetyNumber).not.toBe(roomC.safetyNumber);
  });

  it("verifies append-only key transparency logs and rejects tampering, rollback, or forks", async () => {
    const makeEntry = async (seq: number, prev_hash: string, action: string, device: string): Promise<KeyLogEntry> => {
      const base = {
        seq,
        prev_hash,
        time: 1_700_000_000_000 + seq * 1000,
        action,
        actor: "acct_a",
        account: "acct_a",
        device,
        room: null,
        detail: null,
      };
      return { ...base, entry_hash: await computeKeyLogHash(base) };
    };
    const e1 = await makeEntry(1, KEY_LOG_GENESIS, "device.add", "dev_1");
    const e2 = await makeEntry(2, e1.entry_hash, "room.keys", "dev_1");
    const e3 = await makeEntry(3, e2.entry_hash, "device.remove", "dev_1");

    const full = await verifyKeyLog([e1, e2, e3]);
    expect(full).toEqual({ ok: true, head: { seq: 3, hash: e3.entry_hash } });

    // Incremental fetch starting right after pinned seq 2
    const inc = await verifyKeyLog([e3], { seq: 2, hash: e2.entry_hash });
    expect(inc).toEqual({ ok: true, head: { seq: 3, hash: e3.entry_hash } });

    // Tampered entry_hash
    const badHash = await verifyKeyLog([e1, { ...e2, entry_hash: "f".repeat(64) }]);
    expect(badHash.ok).toBe(false);

    // Broken prev_hash chain
    const badChain = await verifyKeyLog([e1, { ...e2, prev_hash: KEY_LOG_GENESIS }]);
    expect(badChain.ok).toBe(false);

    // Rollback (pinned seq 3, server only returns up to 2)
    const rollback = await verifyKeyLog([e1, e2], { seq: 3, hash: e3.entry_hash });
    expect(rollback.ok).toBe(false);

    // Fork at pinned seq 2
    const fork = await verifyKeyLog([e1, e2, e3], { seq: 2, hash: "a".repeat(64) });
    expect(fork.ok).toBe(false);
  });
});
