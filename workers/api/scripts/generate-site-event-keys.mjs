#!/usr/bin/env node
/**
 * Generate a fresh `SITE_EVENT_KEYS` keyring (one active P-256 signing key) for shared site
 * events (workers/api/docs/site-events.md; devicebasedauth.org joined accounts J7).
 *
 * The keyring goes to stdout only, so pipe it straight into the GitHub secret and it never
 * touches disk, the terminal or a chat:
 *
 *   node workers/api/scripts/generate-site-event-keys.mjs | gh secret set SITE_EVENT_KEYS --env production --repo curtcox/subetha
 *
 * It refuses to print to a terminal. `--kid <id>` names the key (default subetha-events-1). Each site and
 * environment needs its own independent key. GitHub secrets can't be read back: running this
 * again replaces the key, and events signed with the old one stop verifying.
 */

const KID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * A keyring holding one new active signing key.
 * @param {string} [kid]
 * @returns {Promise<[{kid: string, jwk: {kty: string, crv: string, x: string, y: string, d: string}}]>}
 */
export async function generateKeyring(kid = 'subetha-events-1') {
  if (!KID.test(kid)) throw new Error('kid must be 1-64 letters, digits, - or _');
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty = '', crv = '', x = '', y = '', d = '' } = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return [{ kid, jwk: { kty, crv, x, y, d } }];
}

/** @param {string[]} argv */
async function main(argv) {
  const at = argv.indexOf('--kid');
  const kid = at >= 0 ? argv[at + 1] : undefined;
  if (process.stdout.isTTY) {
    console.error('Refusing to print a private key to the terminal. Pipe it, e.g.:\n  node workers/api/scripts/generate-site-event-keys.mjs | gh secret set SITE_EVENT_KEYS --env production --repo curtcox/subetha');
    return 2;
  }
  const keyring = await generateKeyring(kid);
  process.stdout.write(JSON.stringify(keyring));
  console.error(`Generated site event key ${keyring[0].kid}. After the next deploy it appears in /.well-known/jwks.json.`);
  return 0;
}

// Run as a command only; importing it (tests, including the Workers test pool) has no side effects
const entry = globalThis.process?.argv?.[1];
if (entry && decodeURIComponent(new URL(import.meta.url).pathname) === entry) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
