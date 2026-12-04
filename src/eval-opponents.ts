import { fit, sigmoid } from "./bradley-terry";

const MAX_PAIRS = 50;

/** Reserve one paired opening per opponent, then apportion the rest by largest remainder. */
export function allocatePairs(weights: number[], budget: number): number[] {
  const pairs = weights.map(() => 1);
  let remaining = Math.min(budget, MAX_PAIRS * weights.length) - weights.length;
  let eligible = weights.map((_, i) => i);
  while (remaining > 0) {
    const total = eligible.reduce((s, i) => s + weights[i], 0);
    const quotas = eligible.map(i => ({ i, quota: remaining * (total ? weights[i] / total : 1 / eligible.length) }));
    const capped = quotas.filter(({ quota }) => quota >= MAX_PAIRS - 1);
    if (capped.length) {
      for (const { i } of capped) pairs[i] = MAX_PAIRS;
      remaining -= capped.length * (MAX_PAIRS - 1);
      eligible = eligible.filter(i => pairs[i] < MAX_PAIRS);
      continue;
    }
    const ranks = quotas.map(({ i, quota }) => {
      const whole = Math.floor(quota);
      pairs[i] += whole;
      remaining -= whole;
      return { i, remainder: quota - whole };
    }).sort((a, b) => b.remainder - a.remainder || a.i - b.i);
    for (const { i } of ranks.slice(0, remaining)) pairs[i]++;
    break;
  }
  return pairs;
}

export type InternalResult = { milestone: number; opponent: number; games: number; score: number };

export function milestonePairCounts(milestones: number[], history: InternalResult[], game: string): number[] {
  if (!milestones.length) return [];
  if (milestones.length === 1) return [MAX_PAIRS];
  const rounds = [...new Set(history.flatMap(m => [m.milestone, m.opponent]))].sort((a, b) => b - a);
  const parent = new Map(rounds.map(round => [round, round]));
  const root = (round: number) => {
    while (parent.get(round) !== round) {
      const next = parent.get(parent.get(round)!)!;
      parent.set(round, next);
      round = next;
    }
    return round;
  };
  for (const m of history) parent.set(root(m.milestone), root(m.opponent));
  const components = new Map<number, number[]>();
  for (const round of rounds) {
    const group = root(round);
    if (!components.has(group)) components.set(group, []);
    components.get(group)!.push(round);
  }
  const index = new Map<number, number>();
  for (const group of components.values()) group.forEach((round, i) => index.set(round, i));
  const observations = new Map([...components.keys()].map(group => [group, [] as Parameters<typeof fit>[2]]));
  for (const m of history) observations.get(root(m.milestone))!.push({
    first: index.get(m.milestone)!, second: index.get(m.opponent)!, games: m.games, score: m.score,
  });
  const scores = new Map([...components].map(([group, members]) =>
    [group, fit(members.length, members.length, observations.get(group)!, 0).scores]));

  // Disconnected histories have no shared baseline. Align each to the nearest newer measured round.
  const offsets = new Map<number, number>();
  const measured = new Map<number, number>();
  let previous = 0;
  for (const round of rounds) {
    const group = root(round);
    const score = scores.get(group)![index.get(round)!];
    if (!offsets.has(group)) offsets.set(group, previous - score);
    previous = score + offsets.get(group)!;
    measured.set(round, previous);
  }

  const estimates = milestones.map(round => {
    if (!rounds.length) return 0;
    // Ties favor the newer measured generation.
    const adjacent = rounds.reduce((a, b) => Math.abs(b - round) < Math.abs(a - round) ? b : a);
    return measured.get(adjacent)!;
  });
  const weights = estimates.map(score => {
    const diff = estimates[0] - score;
    return sigmoid(diff) * sigmoid(-diff);
  });
  return allocatePairs(weights, game === "gomoku15_multirule" ? 26 : 80);
}
