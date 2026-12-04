export interface Obs {
  first: number;
  second: number;
  games: number;
  score: number;
}
export const ELO = 400 / Math.LN10;
export const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

// Cholesky 分解。只更新同一列中的非零项，早期权重通常只连到附近几轮和少数外部档位。
function factor(info: Float64Array[]) {
  return info.map((row, col) => {
    const diagonal = Math.sqrt(row[col]);
    const below: { index: number; value: number }[] = [];
    for (let index = col + 1; index < info.length; index++) {
      if (info[index][col]) below.push({ index, value: info[index][col] / diagonal });
    }
    for (let i = 0; i < below.length; i++) {
      const { index, value } = below[i];
      for (let j = 0; j <= i; j++) info[index][below[j].index] -= value * below[j].value;
    }
    return { diagonal, below };
  });
}

type Factor = ReturnType<typeof factor>;

// 解 Lx=b，参数向量原地更新。
function forward(l: Factor, x: Float64Array) {
  for (let i = 0; i < l.length; i++) {
    x[i] /= l[i].diagonal;
    for (const { index, value } of l[i].below) x[index] -= value * x[i];
  }
  return x;
}

/** 前 nets 名选手各加一盘虚拟和棋；第 ref 名固定为 0。 */
export function fit(nets: number, size: number, obs: Obs[], ref: number) {
  const total = new Float64Array(size);
  for (const o of obs) {
    total[o.first] += o.games;
    total[o.second] += o.games;
  }
  const slot = (i: number) => i === ref ? -1 : i < ref ? i : i - 1;
  const rows = obs.map(o => {
    // 每份权重的一盘虚拟和棋，按实际盘数分摊给它的所有对手。
    const prior = (o.first < nets ? o.games / total[o.first] : 0) + (o.second < nets ? o.games / total[o.second] : 0);
    return { a: slot(o.first), b: slot(o.second), won: o.score * o.games + prior / 2,
      lost: (1 - o.score) * o.games + prior / 2, games: o.games + prior };
  });
  const theta = new Float64Array(size - 1);
  const information = (gradient: Float64Array) => {
    const lower = Array.from(theta, (_, i) => new Float64Array(i + 1));
    for (const { a, b, won, lost, games } of rows) {
      const diff = (theta[a] ?? 0) - (theta[b] ?? 0);
      const p = sigmoid(diff), q = sigmoid(-diff);
      const g = won * q - lost * p;
      const h = games * p * q;
      if (a >= 0) {
        gradient[a] += g;
        lower[a][a] += h;
      }
      if (b >= 0) {
        gradient[b] -= g;
        lower[b][b] += h;
      }
      if (a >= 0 && b >= 0) lower[Math.max(a, b)][Math.min(a, b)] -= h;
    }
    return factor(lower);
  };
  for (let iter = 0; iter < 200; iter++) {
    const step = new Float64Array(theta.length);
    const l = information(step);
    forward(l, step);
    for (let i = step.length - 1; i >= 0; i--) {
      for (const { index, value } of l[i].below) step[i] -= value * step[index];
      step[i] /= l[i].diagonal;
    }
    const largest = Math.max(...step.map(Math.abs));
    if (largest < 1e-9) break;
    const scale = Math.max(1, largest);
    for (let i = 0; i < theta.length; i++) theta[i] += step[i] / scale;
  }
  const l = information(new Float64Array(theta.length));
  const scores = Array.from({ length: size }, (_, i) => theta[slot(i)] ?? 0);
  /** 分数的线性组合 Σ wᵢθᵢ（权重和为 0）的方差 ‖L⁻¹w‖²，包含共同对手带来的协方差。 */
  const contrast = (weight: (i: number) => number) => {
    const delta = new Float64Array(theta.length);
    for (let i = 0; i < size; i++) if (i !== ref) delta[slot(i)] = weight(i);
    return forward(l, delta).reduce((sum, x) => sum + x * x, 0);
  };
  const variance = (i: number, base: number) => i === base ? 0 : contrast(k => k === i ? 1 : k === base ? -1 : 0);
  return { scores, variance, contrast };
}
