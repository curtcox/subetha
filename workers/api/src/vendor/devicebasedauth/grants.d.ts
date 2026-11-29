// Types for the parts of the vendored @devicebasedauth/verify grants.js that subetha uses (ours).
/** Does a resource pattern ("*", "prefix*" or exact) match a resource? */
export function resourceMatches(pattern: string, resource: string | undefined): boolean;
