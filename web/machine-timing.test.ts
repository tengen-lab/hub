import { expect, it } from "vitest";
import { demoData } from "./demo";
import { recentMachines } from "./machine-timing";
import type { RoundMetric } from "./types";

it("lists each recent or active machine once and uses only the current role's observations", () => {
  const { details, overview } = demoData();
  const d = details["demo-gm15"];
  const current = d.run.current_round;
  const metric = (round: number, machines: NonNullable<RoundMetric["telemetry"]>["machines"]) => ({
    ...d.metrics[0], round, telemetry: { phases: null, machines },
  });
  const timing = (node_id: string, role: "actor" | "learner", busy_pct: number, wait_sec: number, wait_reason: string | null = null) =>
    ({ node_id, role, busy_pct, wait_sec, wait_reason, rate: 15 });
  const rows = recentMachines({ ...d,
    metrics: [
      metric(current - 10, [timing("old", "actor", 100, 0), timing("node_demo2", "actor", 100, 0)]),
      metric(current - 9, [timing("node_demo2", "actor", 60, 40, "enough_workers"),
        timing("anonymous", "actor", 100, 0), timing("node_demo3", "actor", 100, 0)]),
      metric(current, [timing("node_demo2", "learner", 5, 100), timing("node_demo2", "actor", 80, 10, "waiting_for_work")]),
    ],
    active_leases: [d.active_leases[1], { ...d.active_leases[0], node_id: "eval", node_name: "公开评测机", role: "evaluator" }],
  }, overview.nodes);
  expect(rows).toMatchObject([
    { id: "node_demo2", name: "wsl-4090", role: "actor", busy: 70, waitSec: 50, reason: "enough_workers" },
    { id: "eval", name: "公开评测机", role: "evaluator", busy: null, waitSec: null },
    { id: "anonymous", name: "anonymous", role: "actor", busy: 100, waitSec: 0 },
    { id: "node_demo3", name: "lab-2080ti-a", role: "actor", busy: 100, waitSec: 0 },
  ]);
});
