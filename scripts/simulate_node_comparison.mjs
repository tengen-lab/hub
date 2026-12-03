import { compareOutcomes } from "../src/cmh.ts";

let seed = 20261203;
function random() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 2 ** 32;
}

const machines = 3, layers = 4, threshold = 0.001 / machines;
const population = () => Array.from({ length: machines }, () => Array.from({ length: layers }, () => [0, 0, 0]));
function addGames(nodes, n, shift) {
  nodes.forEach((counts, machine) => {
    for (let i = 0; i < n; i++) {
      const layer = i % layers;
      const first = 0.35 + 0.05 * layer + (machine === 0 ? shift : 0);
      const u = random();
      counts[layer][u < first ? 0 : u < first + 0.1 ? 1 : 2]++;
    }
  });
}
function flagged(nodes, machine) {
  const test = compareOutcomes(nodes[machine].map((a, l) => {
    const b = [0, 0, 0];
    nodes.forEach((layers, j) => { if (j !== machine) layers[l].forEach((n, k) => { b[k] += n; }); });
    return { a, b };
  }));
  return test && test.p < threshold;
}

let flags = 0;
for (let trial = 0; trial < 10000; trial++) {
  const nodes = population();
  addGames(nodes, 400, 0);
  flags += nodes.filter((_, i) => flagged(nodes, i)).length;
}
console.log(`Normal: ${flags}/30000 node comparisons flagged at 400 games/node`);
for (const shift of [0.05, 0.10]) {
  const found = [];
  for (let trial = 0; trial < 300; trial++) {
    const nodes = population();
    for (let games = 100; games <= 20000; games += 100) {
      addGames(nodes, 100, shift);
      if (flagged(nodes, 0)) { found.push(games); break; }
    }
  }
  found.sort((a, b) => a - b);
  console.log(`Shift ${shift}: ${found.length}/300 detected; games/node at first flag, median=${found[149]}, p90=${found[269]}`);
}

const exceeded = Math.log(50), within = Math.log(0.5 / 0.99);
for (const machineCount of [1, 10]) {
  seed = 20261203;
  const limit = Math.log(machineCount === 1 ? 1e6 : 2e6);
  let alarms = 0, over = 0;
  const observations = 50_000_000;
  const nodes = Array(machineCount).fill(0);
  let account = 0;
  for (let i = 0; i < observations; i++) {
    const unusual = random() < 0.01;
    if (unusual) over++;
    const x = unusual ? exceeded : within;
    const node = i % machineCount;
    nodes[node] = Math.max(0, nodes[node]) + x;
    if (machineCount > 1) account = Math.max(0, account) + x;
    if (Math.max(nodes[node], account) >= limit) {
      alarms++;
      nodes.fill(0);
      account = 0;
    }
  }
  console.log(`CUSUM (${machineCount} nodes): ${over}/${observations} exceedances; ${alarms} false stops`);
}
