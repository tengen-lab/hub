/// <reference types="node" />
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("meets reuse and model-age limits across fleets, churn and a week on a single machine", () => {
  const rows = execFileSync(
    process.execPath,
    ["scripts/simulate-dispatch.mjs"],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  expect(rows.map((r) => r.nodes)).toEqual([1, 2, 3, 6, 24, 200, 6, 1]);
  for (const r of rows) {
    expect(r.rounds).toBeGreaterThan(20);
    expect(r.stale).toBe(0);
    expect(r.actual_reuse).toBeGreaterThanOrEqual(1);
    expect(r.actual_reuse).toBeLessThanOrEqual(4);
    if (r.nodes <= 3) expect(r.actual_reuse).toBeGreaterThan(3.9);
    if (r.nodes >= 24) expect(r.learner_busy_pct).toBeGreaterThan(99);
    if (r.churn) {
      expect(r.rollbacks).toBe(1);
      expect(r.rewound).toBeGreaterThan(0);
    }
  }
  expect(rows.at(-1)).toMatchObject({ hours: 168, actual_reuse: 4 });
});
