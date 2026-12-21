// The Worker's HTTP context: the Hono app and context types, and the request's principal, which
// is authenticated once and kept on the context.
import type { Context, Hono } from "hono";
import { authenticate } from "./auth.ts";
import type { Env, Principal } from "./types.ts";

export type Vars = { Bindings: Env; Variables: { principal: Principal } };
export type App = Hono<Vars>;
export type C = Context<Vars>;
export type PrincipalFn = (c: C) => Promise<Principal>;

export const principal = async (c: C): Promise<Principal> => {
  let p = c.get("principal");
  if (!p) {
    p = await authenticate(c.req.raw, c.env);
    c.set("principal", p);
  }
  return p;
};
