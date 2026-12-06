import { expect, it } from "vitest";
import { niceTicks } from "./components/chart";

it("picks the nearest round step instead of always rounding up", () => {
  // 训练页天梯分 0–2640、总损失 1.72–3.1，图高 200 时纵轴大约 5 格：原来只剩三条线
  expect(niceTicks(-211, 2851, 5.3)).toEqual([0, 500, 1000, 1500, 2000, 2500]);
  expect(niceTicks(1.61, 3.21, 5.3)).toEqual([1.75, 2, 2.25, 2.5, 2.75, 3]);
  // 约 1000 像素宽的横轴，轮次 560–3260
  expect(niceTicks(560, 3260, 7.1, 1)).toEqual([1000, 1500, 2000, 2500, 3000]);
});

it("keeps at least two ticks on a narrow axis", () => {
  expect(niceTicks(1, 188, 2.2, 1)).toEqual([50, 100, 150]);
});

it("keeps integer steps on integer axes and avoids float noise", () => {
  expect(niceTicks(0, 3, 5, 1)).toEqual([0, 1, 2, 3]);
  expect(niceTicks(0.02, 0.31, 3.5)).toEqual([0.1, 0.2, 0.3]);
});
