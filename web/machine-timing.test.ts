import { expect, it } from "vitest";
import { demoData } from "./demo";
import { machineLanes, WINDOW_MS } from "./machine-timing";
import type { FinishedTask, LeaseRow, RunTiming } from "./types";

it("gives every machine one lane with its gaps, failed work and the task still running", () => {
  const d = demoData().details["demo-gm15"];
  const now = Date.parse("2026-12-05T12:00:00Z");
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const task = (node: string, role: FinishedTask["role"], from: number, to: number, more: Partial<FinishedTask> = {}): FinishedTask => ({
    id: `${node}-${from}`, node_id: node, node_name: node, role, task_kind: null, model_round: 7, milestone: null, leased_at: at(from), completed_at: at(to), wasted: 0, ...more,
  });
  const lease = (node: string, role: LeaseRow["role"], from: number, more: Partial<LeaseRow> = {}): LeaseRow => ({
    ...d.active_leases[0], id: `${node}-live`, node_id: node, node_name: node, role, task_kind: null, model_round: 8, milestone: null, last_sps: 0, leased_at: at(from), ...more,
  });
  const lanes = machineLanes({ ...d,
    recent_tasks: [
      task("slow", "actor", 20, 10), task("slow", "actor", 10, 5, { wasted: 1 }),
      task("fast", "actor", 10, 6),
      task("gpu", "learner", 40, 4, { task_kind: "verify_eval", milestone: 928 }),
    ],
    active_leases: [lease("fast", "actor", 4, { last_sps: 900 }), lease("slow", "actor", 5, { last_sps: 100 }), lease("gpu", "learner", 4), lease("judge", "evaluator", 2, { milestone: 944, last_games_done: 30, heartbeat_at: at(1) })],
  }, [], now);
  expect(lanes.map((l) => [l.name, l.rate, Math.round(l.busy * 100)])).toEqual([["gpu", null, 100], ["fast", 900, 80], ["slow", 100, 100], ["judge", 0.5, 100]]);
  // 窗口开始前就在做的任务从窗口左边画起
  expect(lanes[0].tasks[0]).toMatchObject({ kind: "eval", text: "复核第928轮", from: now - WINDOW_MS, open: false });
  expect(lanes[2].tasks.map((t) => [t.wasted, t.open])).toEqual([[false, false], [true, false], [false, true]]);
});

it("picks lane role and speed from the latest chronological task and treats verify_eval as evaluator work", () => {
  const d = demoData().details["demo-gm15"];
  const now = Date.parse("2026-12-05T12:00:00Z");
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const task = (id: string, role: FinishedTask["role"], from: number, to: number, more: Partial<FinishedTask> = {}): FinishedTask => ({
    id, node_id: "hybrid", node_name: "4070tis", role, task_kind: role === "actor" ? "self_play_batch" : "verify_eval",
    model_round: 8, milestone: role === "learner" ? 2848 : null, leased_at: at(from), completed_at: at(to), wasted: 0, ...more,
  });
  const lease = (role: LeaseRow["role"], from: number, more: Partial<LeaseRow> = {}): LeaseRow => ({
    ...d.active_leases[0], id: "live", node_id: "hybrid", node_name: "4070tis", role, task_kind: "verify_eval",
    model_round: null, milestone: 2880, last_sps: 0, last_games_done: 0, leased_at: at(from), heartbeat_at: at(from - 0.5), ...more,
  });
  const rates: RunTiming["rates"] = [
    { node_id: "hybrid", role: "learner", rate: 3.21 },
    { node_id: "hybrid", role: "actor", rate: 6352 },
  ];

  // recent_tasks 按 completed_at DESC（新在前、旧在后）返回时，不能被更早的 verify_eval 覆盖成 learner。
  const settled = machineLanes({ ...d,
    recent_tasks: [task("new-play", "actor", 4, 2), task("old-verify", "learner", 10, 9)],
    active_leases: [],
  }, rates, now);
  expect(settled).toHaveLength(1);
  expect(settled[0]).toMatchObject({ role: "actor", rate: 6352 });

  // 正在跑 verify_eval 时应归入 evaluator（不拿历史 learner 步/秒 冒充评测速度）。
  const verifying = machineLanes({ ...d,
    recent_tasks: [task("old-play", "actor", 8, 5)],
    active_leases: [lease("learner", 1)],
  }, rates, now);
  expect(verifying[0]).toMatchObject({ role: "evaluator", rate: null });
});
