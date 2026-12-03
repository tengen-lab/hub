// Counts are first wins, draws and second wins, in that order for both groups.
export type Counts = [number, number, number];
export interface Stratum { a: Counts; b: Counts }

// The one-degree-of-freedom chi-square tail is erfc(sqrt(Q/2)). Evaluate its
// gamma integral by a series near zero and a continued fraction in the tail.
function chiSquareOneTail(q: number) {
  const x = q / 2;
  if (x === 0) return 1;
  const scale = Math.exp(-x + 0.5 * Math.log(x)) / Math.sqrt(Math.PI);
  if (x < 1.5) {
    let term = 2;
    let sum = term;
    for (let i = 1; i < 100; i++) {
      term *= x / (0.5 + i);
      sum += term;
      if (term < sum * Number.EPSILON) break;
    }
    return 1 - scale * sum;
  }
  let b = x + 0.5;
  let c = 1e300;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < 200; i++) {
    const a = -i * (i - 0.5);
    b += 2;
    d = 1 / (a * d + b);
    c = b + a / c;
    const factor = d * c;
    h *= factor;
    if (Math.abs(factor - 1) < 4 * Number.EPSILON) break;
  }
  return scale * h;
}

export function compareOutcomes(strata: Stratum[]) {
  const expected = [[0, 0, 0], [0, 0, 0]];
  const diff = [0, 0];
  let v00 = 0, v01 = 0, v11 = 0, games = 0;
  for (const { a, b } of strata) {
    const n = a[0] + a[1] + a[2], m = b[0] + b[1] + b[2];
    if (!n || !m) continue;
    const total = n + m;
    const probs = a.map((ai, i) => (ai + b[i]) / total);
    for (let i = 0; i < 3; i++) {
      expected[0][i] += n * probs[i];
      expected[1][i] += m * probs[i];
    }
    games += n;
    diff[0] += a[0] - n * probs[0];
    diff[1] += a[1] - n * probs[1];
    const factor = n * m / (total - 1);
    v00 += factor * probs[0] * (1 - probs[0]);
    v11 += factor * probs[1] * (1 - probs[1]);
    v01 -= factor * probs[0] * probs[1];
  }
  if (!(v00 + v11 > 0) || expected.flat().some((e) => e > 0 && e < 5)) return null;
  const det = v00 * v11 - v01 * v01;
  if (det <= 16 * Number.EPSILON * v00 * v11) {
    const q = v00 >= v11 ? diff[0] ** 2 / v00 : diff[1] ** 2 / v11;
    return { q, df: 1, p: chiSquareOneTail(q), games };
  }
  const q = (v11 * diff[0] ** 2 - 2 * v01 * diff[0] * diff[1] + v00 * diff[1] ** 2) / det;
  return { q, df: 2, p: Math.exp(-q / 2), games };
}
