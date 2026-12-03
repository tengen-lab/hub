import { describe, expect, it } from "vitest";
import { compareOutcomes } from "../src/cmh";

describe("stratified outcome comparisons", () => {
  it("matches the two-dimensional hypergeometric covariance calculation", () => {
    const r = compareOutcomes([{ a: [40, 10, 50], b: [30, 20, 50] }, { a: [10, 10, 20], b: [20, 20, 20] }])!;
    // Independent rational calculation: Q = 170266987 / 39950698.
    expect(r.df).toBe(2);
    expect(r.q).toBeCloseTo(4.261927714003895, 12);
    expect(r.p).toBeCloseTo(0.11872280687803682, 12);
  });
  it("uses one degree of freedom without draws, including small tail probabilities", () => {
    const r = compareOutcomes([{ a: [45, 0, 55], b: [65, 0, 35] }, { a: [20, 0, 10], b: [24, 0, 16] }])!;
    // Q = 17593988 / 3699949; reference tail from Python math.erfc(sqrt(Q/2)).
    expect(r.df).toBe(1);
    expect(r.p).toBeCloseTo(0.029209941633337237, 13);
    expect(compareOutcomes([{ a: [80, 20, 0], b: [20, 80, 0] }])!.df).toBe(1);
  });
  it("requires shared strata and sufficient expected counts for both groups", () => {
    expect(compareOutcomes([{ a: [99, 1, 0], b: [80, 1, 0] }])).toBeNull();
    expect(compareOutcomes([{ a: [6, 6, 6], b: [0, 0, 0] }])).toBeNull();
    expect(compareOutcomes([{ a: [0, 40, 0], b: [0, 80, 0] }])).toBeNull();
    expect(compareOutcomes([{ a: [20, 10, 70], b: [100, 50, 350] }, { a: [350, 50, 100], b: [70, 10, 20] }])!.p).toBeCloseTo(1);
  });
});
