/**
 * Provenance statements (task B17 VX12, spec/provenance.md): devicebasedauth.org's signed record
 * that a publisher put content with a given hash on a site, saying where it came from (a GitHub
 * commit, a Claude artifact, a OneDrive file at a version, …) and how DBA knows that. One format
 * for every vendor source (GH5, AN11, OA11, MS13, GO12), checked the same way by the JS, Python
 * and Go verifiers (spec/vectors/provenance.json).
 */
import { DEFAULT_ISSUER } from './credential.js';
import { fail, verifyIssued } from './issued.js';
import { isObject } from './shapes.js';

export const PROVENANCE_TYP = 'dba-provenance+jwt';
/** How DBA knows the source: the publisher said so, a verified workload credential said so, or DBA's proxy fetched it. */
export const PROVENANCE_ASSERTED_BY = Object.freeze(['publisher', 'workload', 'proxy']);

const GITHUB_REPO = ['repository', 'repository_id', 'sha'];
const MICROSOFT = { required: ['drive_id', 'item_id', 'version'], made: 'Microsoft 365' };
const GOOGLE_FILE = { required: ['file_id', 'revision'], made: 'Google Workspace' };
const URL_ONLY = { optional: ['url'] };

/**
 * Source kinds: the members each requires and allows (`url` is an https URL, every other member a
 * string of 1–255 characters), and what made the content, for "Made with …" on the page.
 */
export const PROVENANCE_KINDS = Object.freeze({
  upload: {},
  'github.commit': { required: GITHUB_REPO, optional: ['path', 'ref'] },
  'github.release': { required: [...GITHUB_REPO, 'tag'], optional: ['asset'] },
  'github.gist': { required: ['gist_id', 'revision'], optional: ['path'] },
  'github.actions': { required: [...GITHUB_REPO, 'ref', 'workflow_ref', 'run_id'], optional: ['github_host'] },
  'claude.artifact': { optional: ['url', 'version_id'], made: 'Claude' },
  'claude.file': { required: ['file_id'], made: 'Claude' },
  'chatgpt.work': { ...URL_ONLY, made: 'ChatGPT' },
  'chatgpt.site': { ...URL_ONLY, made: 'ChatGPT' },
  codex: { ...URL_ONLY, made: 'Codex' },
  'microsoft.onedrive': MICROSOFT, 'microsoft.sharepoint': MICROSOFT, 'microsoft.word': MICROSOFT, 'microsoft.excel': { ...MICROSOFT, optional: ['worksheet'] }, 'microsoft.powerpoint': MICROSOFT,
  'google.drive': GOOGLE_FILE, 'google.docs': GOOGLE_FILE, 'google.sheets': GOOGLE_FILE, 'google.slides': GOOGLE_FILE,
  'google.photos': { required: ['media_item_id'], made: 'Google Photos' },
  'google.ai_studio': { ...URL_ONLY, made: 'Gemini' },
  'gemini.canvas': { ...URL_ONLY, made: 'Gemini' }
});

const SHA256 = /^[0-9a-f]{64}$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
const isShort = v => typeof v === 'string' && v.length >= 1 && v.length <= 255;
const isHttpsUrl = v => typeof v === 'string' && v.length <= 2048 && /^https:\/\/[^\s/?#]+(?:[/?#][^\s]*)?$/.test(v);

const unknownKeys = (object, known) => Object.keys(object).filter(k => !known.includes(k));

function contentProblems(c) {
  if (!isObject(c) || typeof c.sha256 !== 'string' || !SHA256.test(c.sha256)) return ['content.sha256 must be 64 lower-case hex digits'];
  const problems = [];
  if (c.size !== undefined && !(Number.isSafeInteger(c.size) && c.size >= 0)) problems.push('content.size must be a whole number of bytes');
  if (c.media_type !== undefined && !(typeof c.media_type === 'string' && MEDIA_TYPE.test(c.media_type))) problems.push('content.media_type must be a media type');
  const extra = unknownKeys(c, ['sha256', 'size', 'media_type']);
  if (extra.length) problems.push(`content has unknown members ${extra.join(', ')}`);
  return problems;
}

/** The problem with one member of a source, or null. `kind` and `asserted_by` are checked before. */
function memberProblem(source, name, allowed) {
  if (name === 'kind' || name === 'asserted_by') return null;
  if (!allowed.includes(name)) return `source.${name} is not allowed for ${source.kind}`;
  if (name === 'url') return isHttpsUrl(source.url) ? null : 'source.url must be an https URL';
  return isShort(source[name]) ? null : `source.${name} must be a string of 1-255 characters`;
}

function sourceProblems(s) {
  const kind = isObject(s) && typeof s.kind === 'string' && Object.hasOwn(PROVENANCE_KINDS, s.kind) ? PROVENANCE_KINDS[s.kind] : null;
  if (!kind) return [`source.kind must be one of ${Object.keys(PROVENANCE_KINDS).join(', ')}`];
  const { required = [], optional = [] } = kind;
  return [
    ...(PROVENANCE_ASSERTED_BY.includes(s.asserted_by) ? [] : [`source.asserted_by must be one of ${PROVENANCE_ASSERTED_BY.join(', ')}`]),
    ...required.filter(k => s[k] === undefined).map(k => `source.${k} is required for ${s.kind}`),
    ...Object.keys(s).map(k => memberProblem(s, k, [...required, ...optional])).filter(Boolean)
  ];
}

/** Problems with a statement payload (empty when valid). */
export function validateProvenancePayload(p) {
  const problems = [];
  if (!isObject(p)) return ['payload must be an object'];
  if (typeof p.iss !== 'string') problems.push('iss is required');
  if (!isShort(p.aud)) problems.push('aud must name the site');
  if (!isShort(p.sub)) problems.push('sub must name the publisher');
  if (typeof p.jti !== 'string' || !/^prv_[0-9A-Z]{16}$/.test(p.jti)) problems.push('jti must be prv_ and 16 characters');
  if (!Number.isSafeInteger(p.iat) || p.iat < 0) problems.push('iat must be a NumericDate');
  problems.push(...contentProblems(p.content), ...sourceProblems(p.source));
  const extra = unknownKeys(p, ['iss', 'aud', 'sub', 'jti', 'iat', 'content', 'source']);
  if (extra.length) problems.push(`unknown claims ${extra.join(', ')}`);
  return problems;
}

/** What made the content, for "Made with …" ("Claude", "Microsoft 365", …), or null. */
export const provenanceMadeWith = payload => PROVENANCE_KINDS[payload?.source?.kind]?.made ?? null;

/**
 * Verify a provenance statement: issuer signature (a kid from `jwks`), typ, issuer, claims, and,
 * when given, the site (`audience`) and the content hash (`sha256`). Returns { header, payload }.
 * Errors (VerificationError codes): invalid_format, wrong_type, unknown_kid, invalid_signature,
 * wrong_issuer, invalid_claims, wrong_audience, wrong_content. Statements do not expire; verify
 * once when the content is published and keep the result, since issuer keys leave the JWKS.
 */
export async function verifyProvenance(jws, { jwks, issuer = DEFAULT_ISSUER, audience, sha256 } = {}) {
  const { header, payload } = await verifyIssued(jws, { jwks, issuer, typs: [PROVENANCE_TYP], name: 'Provenance' });
  const problems = validateProvenancePayload(payload);
  if (problems.length) fail('invalid_claims', problems.join('; '));
  if (audience !== undefined && payload.aud !== audience) fail('wrong_audience', `Statement is for ${payload.aud}, not ${audience}`);
  if (sha256 !== undefined && payload.content.sha256 !== sha256) fail('wrong_content', 'Statement is for other content');
  return { header, payload };
}
