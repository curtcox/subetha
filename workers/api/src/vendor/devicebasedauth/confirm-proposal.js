import { isObject } from './shapes.js';

/**
 * `confirm` in an enrollment request (dba-enroll+jwt; spec/credential.md §9): the periodic
 * confirmation whoever asks for a device proposes. Only the owner's approval sets the credential's
 * own `confirm`; this fills in the form they approve with. Whole hours and minutes, as that form has.
 */
const HOUR = 3600;
const MINUTE = 60;
const MAX_HOURS = 168;
const MAX_MINUTES = 60;
const MAX_GATES = 4;
const FIELDS = ['every_s', 'timeout_s', 'on_timeout', 'gates'];
/** A gate's id, or a kind of gate such as "webauthn". */
const GATE = /^(?:gate_[A-Za-z0-9]{8,64}|[a-z][a-z_-]{0,31})$/;

const wholeUnits = (value, unit, max) => Number.isSafeInteger(value) && value % unit === 0 && value >= unit && value <= max * unit;

/** What is wrong with a proposed `confirm`, or null. */
export function confirmProposalProblem(confirm) {
  if (!isObject(confirm)) return 'confirm must be an object';
  const { every_s, timeout_s, on_timeout, gates } = confirm;
  const unknown = Object.keys(confirm).find(key => !FIELDS.includes(key));
  if (unknown !== undefined) return `confirm takes ${FIELDS.join(', ')}`;
  if (!wholeUnits(every_s, HOUR, MAX_HOURS)) return `confirm.every_s must be whole hours in seconds, ${HOUR} to ${MAX_HOURS * HOUR}`;
  if (timeout_s !== undefined && !wholeUnits(timeout_s, MINUTE, MAX_MINUTES)) return `confirm.timeout_s must be whole minutes in seconds, ${MINUTE} to ${MAX_MINUTES * MINUTE}`;
  if (on_timeout !== undefined && !['deny', 'allow'].includes(on_timeout)) return 'confirm.on_timeout must be "deny" or "allow"';
  if (gates !== undefined && !(Array.isArray(gates) && gates.length >= 1 && gates.length <= MAX_GATES && gates.every(gate => typeof gate === 'string' && GATE.test(gate)))) return `confirm.gates must list 1 to ${MAX_GATES} gate ids or kinds, such as "webauthn"`;
  return null;
}
