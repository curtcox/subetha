// `subetha handles`: list held handles, quote availability/price, and claim an additional handle.
import type { SubEtha } from "./client.ts";
import type { Flags } from "./alert-cli.ts";

export interface HandlesCliIo {
  out: (s: string) => void;
  err: (s: string) => void;
  ask?: (question: string) => Promise<string>;
}

const usd = (micros: number) => `$${(micros / 1e6).toFixed(6)}`;
const normalize = (raw: string) => raw.trim().replace(/^@/, "");
const yes = (s: string) => /^y(es)?$/i.test(s.trim());

function formatQuote(q: { handle: string; owned: boolean; available: boolean; price_usd_micros: number }): string {
  if (q.owned) return `@${q.handle} is already yours`;
  if (!q.available) return `@${q.handle} is unavailable (taken, reserved, or additional-handle limit reached)`;
  return `@${q.handle} is available for ${usd(q.price_usd_micros)} (once; handles can't be renamed)`;
}

export async function handlesCommand(client: SubEtha, pos: string[], flags: Flags, io: HandlesCliIo): Promise<number> {
  const sub = pos.shift() ?? "list";
  switch (sub) {
    case "list": {
      const acct = await client.account();
      const other = acct.other_handles ?? [];
      const handles = [...(acct.handle ? [acct.handle] : []), ...other];
      if (flags.json) {
        io.out(JSON.stringify({ handle: acct.handle, other_handles: other, handles }, null, 2));
        return 0;
      }
      if (!handles.length) {
        io.out(acct.former_handle ? `(no handles; former: @${acct.former_handle})` : "(no handles)");
        return 0;
      }
      if (acct.handle) io.out(`@${acct.handle} (primary)`);
      for (const h of other) io.out(`@${h}`);
      return 0;
    }
    case "quote":
    case "check": {
      const raw = pos.shift();
      if (!raw) throw new Error("usage: subetha handles quote <handle>");
      const q = await client.handleQuote(normalize(raw));
      io.out(flags.json ? JSON.stringify(q, null, 2) : formatQuote(q));
      return 0;
    }
    case "claim": {
      const raw = pos.shift();
      if (!raw) throw new Error("usage: subetha handles claim <handle> [--dry-run] [--yes]");
      const handle = normalize(raw);
      const q = await client.handleQuote(handle);
      if (flags["dry-run"]) {
        io.out(flags.json ? JSON.stringify(q, null, 2) : formatQuote(q));
        return 0;
      }
      if (q.owned) {
        io.out(flags.json ? JSON.stringify({ handle: q.handle, charged_usd_micros: 0, owned: true }) : `@${q.handle} is already yours`);
        return 0;
      }
      if (!q.available) throw new Error(formatQuote(q));
      if (!flags.yes && !flags.y) {
        if (!io.ask) {
          io.err(`@${q.handle} costs ${usd(q.price_usd_micros)} and can't be renamed. Re-run with --yes to claim it.`);
          return 1;
        }
        const answer = await io.ask(`Claim @${q.handle} for ${usd(q.price_usd_micros)}? Handles can't be renamed. [y/N] `);
        if (!yes(answer)) {
          io.err("Not claimed.");
          return 1;
        }
      }
      const claimed = await client.claimHandle(q.handle);
      io.out(flags.json ? JSON.stringify(claimed) : `claimed @${claimed.handle} (charged ${usd(claimed.charged_usd_micros)})`);
      return 0;
    }
    default:
      throw new Error("usage: subetha handles list | handles quote <handle> | handles claim <handle> [--dry-run] [--yes]");
  }
}
