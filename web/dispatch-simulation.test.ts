/// <reference types="node" />
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("keeps the learner supplied without aging out excess shards across fleet sizes and churn", () => {
  const rows = execFileSync(process.execPath, ["scripts/simulate-dispatch.mjs"], { encoding: "utf8" }).trim().split("\n").map((s) => JSON.parse(s));
  expect(rows.map((r) => r.n)).toEqual([1,2,3,6,6,24,200]);
  for (const r of rows) {
    expect(r.adaptive.stale).toBe(0);
    expect(r.adaptive.done).toBeGreaterThan(100);
    expect(r.adaptive.done).toBeGreaterThanOrEqual(r.fixed12.done);
    expect(r.adaptive.age).toBeLessThanOrEqual(r.fixed12.age);
    if (r.churn) expect(r.adaptive.rollbacks).toBe(1);
    else if (r.n > 1) expect(r.adaptive.busy).toBeGreaterThan(99);
  }
});
