// `subetha export …`: the whole account as JSON, or sealed on this device into a 256t export bundle.
import type { Flags } from "./alert-cli.ts";
import type { SubEtha } from "./client.ts";
import { isContentId, newExportKey, openExport, parseExportBundle, sealExport, type ExportEntry, type ExportKey } from "./export-bundle.ts";

/** Files on this device, for `--bundle`, `add` and `open` (Node only). */
export interface ExportFiles {
  /** Where the key that opens sealed exports is kept. */
  keyPath: string;
  /** What a file holds, or null when there is none. */
  read: (path: string) => Promise<string | null>;
  /** Writes a file whole that only its owner can read, making its folder when there is none. */
  write: (path: string, text: string) => Promise<void>;
}
export interface ExportCliIo { out: (s: string) => void; err: (s: string) => void; exportFiles?: ExportFiles }

const EXPORT_HELP = `usage:
  subetha export                                  everything in your account, as JSON (free; needs an admin token)
  subetha export --bundle FOLDER                  seal it on this device and list it in a 256t export bundle
  subetha export add FILE --service NAME --bundle FOLDER [--type application/json]
                                                  seal another service's export and list it there too
  subetha export open FILE                        print what a sealed file holds`;

const MANIFEST = "bundle.jwe";
/** Printing adds a newline, so a file's own last one is left out. */
const line = (text: string) => text.replace(/\n$/, "");
const inFolder = (folder: string, name: string) => `${folder.replace(/[/\\]+$/, "")}/${name}`;

async function savedKey(files: ExportFiles): Promise<ExportKey | null> {
  const text = await files.read(files.keyPath);
  if (text === null) return null;
  const key = (() => { try { return JSON.parse(text) as Partial<ExportKey>; } catch { return null; } })();
  if (!key?.publicJwk || !key.privateJwk) throw new Error(`${files.keyPath} is not an export key file`);
  return key as ExportKey;
}

/** The key that seals this device's exports: made, and saved before anything is sealed to it, on first use. */
async function keyFor(files: ExportFiles, folderHasBundle: boolean): Promise<ExportKey> {
  const saved = await savedKey(files);
  if (saved) return saved;
  if (folderHasBundle) throw new Error(`that bundle was sealed with a key that isn't here: copy its key file to ${files.keyPath}, or use a new folder`);
  const key = await newExportKey();
  await files.write(files.keyPath, `${JSON.stringify(key, null, 2)}\n`);
  return key;
}

async function addToBundle(files: ExportFiles, folder: string, made: { service: string; mediaType: string; load: () => Promise<string> }, io: ExportCliIo): Promise<void> {
  const manifestPath = inFolder(folder, MANIFEST), before = await files.read(manifestPath);
  const key = await keyFor(files, before !== null);
  const listed: ExportEntry[] = before === null ? [] : parseExportBundle(await openExport(key, before)).exports;
  const { sealed, entry } = await sealExport(key, made.service, made.mediaType, await made.load());
  const manifest = JSON.stringify({ format: "256t-export-bundle", version: 1, exports: [...listed, entry] }, null, 2);
  parseExportBundle(manifest); // what is written must be what a reader takes
  const bundle = await sealExport(key, made.service, "application/json", manifest);
  await files.write(inFolder(folder, `${entry.cid}.jwe`), sealed);
  await files.write(manifestPath, bundle.sealed);
  io.err(`Sealed the ${made.service} export. ${folder} holds ${listed.length + 1} and the list of them (${MANIFEST}); all of it is sealed, so it can be stored anywhere.`);
  io.err(`Key file: ${files.keyPath} (keep a copy somewhere safe and apart from the folder; without it nobody can open the exports)`);
  io.err("The bundle's CID, once its files are stored as 256t content:");
  io.out(bundle.entry.cid);
}

export async function exportCommand(client: SubEtha, pos: string[], flags: Flags, io: ExportCliIo): Promise<number> {
  const [sub, path] = pos;
  const account = async () => `${JSON.stringify(await client.exportAccount(), null, 2)}\n`;
  if (!sub && flags.bundle === undefined) { io.out(line(await account())); return 0; }
  const files = io.exportFiles;
  if (!files) throw new Error("sealing and opening exports needs Node");
  const folder = typeof flags.bundle === "string" ? flags.bundle : null;
  if (!sub && folder) {
    await addToBundle(files, folder, { service: "subetha", mediaType: "application/json", load: account }, io);
    return 0;
  }
  const load = async () => {
    const text = await files.read(path!);
    if (text === null) throw new Error(`no file at ${path}`);
    return text;
  };
  if (sub === "add" && path && folder && typeof flags.service === "string") {
    await addToBundle(files, folder, { service: flags.service, mediaType: typeof flags.type === "string" ? flags.type : "application/json", load }, io);
    return 0;
  }
  if (sub === "open" && path) {
    const key = await savedKey(files);
    if (!key) throw new Error(`no export key at ${files.keyPath}`);
    const name = path.split(/[/\\]/).pop()!.replace(/\.jwe$/, "");
    io.out(line(await openExport(key, await load(), isContentId(name) ? name : undefined)));
    return 0;
  }
  throw new Error(EXPORT_HELP);
}
