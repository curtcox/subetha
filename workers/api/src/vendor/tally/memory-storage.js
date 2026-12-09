/**
 * An in-memory storage with the Durable Object storage API the meter uses (`get`, `put`,
 * `delete`, `list({ prefix })`). For tests and local scripts; services pass `ctx.storage`.
 */
export function memoryStorage() {
  const map = new Map();
  const copy = v => (v === undefined ? undefined : structuredClone(v));
  return {
    map,
    async get(key) { return copy(map.get(key)); },
    async put(key, value) { map.set(key, copy(value)); },
    async delete(key) { return map.delete(key); },
    async list({ prefix = '' } = {}) {
      return new Map([...map].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, copy(v)]));
    }
  };
}
