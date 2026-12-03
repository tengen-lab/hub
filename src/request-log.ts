import { AsyncLocalStorage } from "node:async_hooks";
interface Usage {
  rows_read: number;
  rows_written: number;
  node_id: string | null;
  lease_id: string | null;
  quiet: boolean;
}
export const requestLog = new AsyncLocalStorage<Usage>();
export const newUsage = (): Usage => ({
  rows_read: 0,
  rows_written: 0,
  node_id: null,
  lease_id: null,
  quiet: false,
});
export function identify(node: unknown, lease?: unknown) {
  const s = requestLog.getStore();
  if (!s) return;
  if (typeof node === "string" && /^node_[a-f0-9]{12}$/.test(node))
    s.node_id = node;
  if (typeof lease === "string" && /^lease_[a-f0-9]{14}$/.test(lease))
    s.lease_id = lease;
}
const cache = new WeakMap<D1Database, D1Database>();
export function measuredDatabase(db: D1Database) {
  const known = cache.get(db);
  if (known) return known;
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const count = <T extends D1Result>(r: T) => {
    const s = requestLog.getStore();
    if (s) {
      s.rows_read += r.meta.rows_read;
      s.rows_written += r.meta.rows_written;
    }
    return r;
  };
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, key) {
        if (key === "bind")
          return (...args: unknown[]) => wrap(target.bind(...args));
        if (key === "all" || key === "run")
          return async () => count(await target[key]());
        if (key === "first")
          return async (col?: string) => {
            const row = count(await target.all<Record<string, unknown>>())
              .results[0];
            if (row && col !== undefined && !(col in row))
              throw new Error("Missing result column");
            return row === undefined
              ? null
              : col === undefined
                ? row
                : row[col];
          };
        const v = Reflect.get(target, key, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    originals.set(proxy, stmt);
    return proxy;
  };
  const proxy = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => wrap(target.prepare(sql));
      if (key === "batch")
        return async (stmts: D1PreparedStatement[]) =>
          (await target.batch(stmts.map((s) => originals.get(s) ?? s))).map(
            count,
          );
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  cache.set(db, proxy);
  return proxy;
}
export function safeError(err: unknown) {
  if (!(err instanceof Error)) return "worker_error";
  return (
    err.message.match(/\bSQLITE_[A-Z_]+\b/)?.[0] ??
    (["TypeError", "RangeError", "SyntaxError"].includes(err.name)
      ? err.name
      : "worker_error")
  );
}
