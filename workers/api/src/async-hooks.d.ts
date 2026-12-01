// The one piece of node:async_hooks the Worker uses (nodejs_compat provides it; agent-traffic.ts).
// Declared here because @types/node clashes with @cloudflare/workers-types.
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    getStore(): T | undefined;
    run<R>(store: T, fn: () => R): R;
  }
}
