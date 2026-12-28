import { DBA_NAMESPACE, type DbaAction } from "../dba.ts";
import { authorizeDbaOnline, sha256Base64url } from "../dba-online.ts";
import { ApiError } from "../errors.ts";
import type { C } from "../http.ts";
import type { DbaDevicePrincipal } from "../notify.ts";

export const WORKSPACE_SETUP = "workspaces:setup";
export const WORKSPACE_CHANNELS_WRITE = "workspaces:channels:write";

export function requireWorkspaceGrant(device: DbaDevicePrincipal, action: DbaAction, workspace: string, online: boolean) {
  const resource = `@${workspace}`;
  const allowed = online ? device.dba.canRequestOnline(action, resource) : device.dba.allows(action, resource);
  if (!allowed) throw new ApiError("forbidden", `this credential has no grant for ${DBA_NAMESPACE}:${action} on ${resource}`, { required_scope: `${DBA_NAMESPACE}:${action}` });
}

export async function approveWorkspaceChange(c: C, device: DbaDevicePrincipal, workspace: string) {
  await authorizeDbaOnline(c, device, WORKSPACE_SETUP, `@${workspace}`, await sha256Base64url(await c.req.text()));
}
