/** Checks on untrusted JSON values that every constraint's validator shares. */

/** A JSON object: not null, not an array. */
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Is `value` an object with only `allowed` keys? Adds what is wrong to `errors`; false when it is no object. */
export function checkKeys(value, allowed, path, errors) {
  if (!isObject(value)) { errors.push(`${path} must be an object`); return false; }
  for (const key of Object.keys(value)) if (!allowed.has(key)) errors.push(`${path}.${key} is not a known constraint`);
  return true;
}
