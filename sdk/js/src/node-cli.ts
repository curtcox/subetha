// Node entry point for the CLI.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { main, type Config } from "./cli.ts";
import { startLan } from "./edge/lan-node.ts";

const dir = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "subetha");
const file = join(dir, "config.json");

// `subetha chat bridge …` serves HTTP and keeps its own state file: Node only (chat-bridge-cli.ts).
const argv = process.argv.slice(2);
if (argv[0] === "chat" && argv[1] === "bridge") {
  const { runBridgeCli } = await import("./chat-bridge-cli.ts");
  process.exit(await runBridgeCli(argv.slice(2), { out: (s) => process.stdout.write(s + "\n"), err: (s) => process.stderr.write(s + "\n"), env: process.env, outIsTTY: !!process.stdout.isTTY }));
}

const code = await main(argv, {
  out: (s) => process.stdout.write(s + "\n"),
  err: (s) => process.stderr.write(s + "\n"),
  env: process.env,
  hostname: hostname(),
  // `dba [--profile NAME] headers METHOD URL` prints "Name: value" lines (devicebasedauth.org CLI).
  dbaHeaders: (method, url, profile) => new Promise((resolve, reject) => {
    const args = [...(profile ? ["--profile", profile] : []), "headers", method, url];
    execFile(process.env.DBA_CLI ?? "dba", args, (error, stdout, stderr) => {
      if (error) return reject(new Error((error as NodeJS.ErrnoException).code === "ENOENT" ? "the dba CLI is not installed (https://devicebasedauth.org)" : `dba headers failed: ${stderr.trim() || error.message}`));
      const headers: Record<string, string> = {};
      for (const line of stdout.split("\n")) { const i = line.indexOf(": "); if (i > 0) headers[line.slice(0, i)] = line.slice(i + 2).trim(); }
      resolve(headers);
    });
  }),
  readFile: async (p) => ({ name: basename(p), bytes: new Uint8Array(await readFile(p)) }),
  // `chat post -e`: like `git commit`, the message is written in $VISUAL or $EDITOR.
  editText: async (initial) => {
    const tmp = await mkdtemp(join(tmpdir(), "subetha-"));
    const path = join(tmp, "message.subetha.md"); // editors with the SubEtha extension pick its language
    try {
      await writeFile(path, initial);
      const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === "win32" ? "notepad" : "vi");
      const r = spawnSync(`${editor} "${path}"`, { stdio: "inherit", shell: true });
      if (r.status !== 0) throw new Error(`${editor} exited with ${r.status ?? r.signal}`);
      return await readFile(path, "utf8");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  },
  readConfig: async () => { try { return JSON.parse(await readFile(file, "utf8")) as Config; } catch { return {}; } },
  writeConfig: async (c) => { await mkdir(dir, { recursive: true }); await writeFile(file, JSON.stringify(c, null, 2), { mode: 0o600 }); },
  startLan,
}, async () => {
  if (process.stdin.isTTY) return "triggered";
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s.replace(/\n$/, "");
});
process.exit(code);
