// 每台机器最近在做什么：一台一条泳道，一段是一个任务。纯函数。
import type { FinishedTask, LeaseRow, RunDetail, RunTiming, WorkerRole } from "./types";

export type TaskKind = "learn" | "play" | "eval";
export interface LaneTask {
  id: string;
  kind: TaskKind;
  text: string;
  from: number;
  to: number;
  open: boolean;
  wasted: boolean;
}
export interface Lane {
  id: string;
  name: string;
  role: WorkerRole;
  /** 学习是步/秒，对弈是评估/秒，评测是盘/秒 */
  rate: number | null;
  /** 从窗口内第一个任务到现在，有任务的时间占比 */
  busy: number;
  tasks: LaneTask[];
}

export const WINDOW_MS = 30 * 60_000;
const ORDER: WorkerRole[] = ["learner", "actor", "evaluator"];
const KIND_ROLE: Record<TaskKind, WorkerRole> = { learn: "learner", play: "actor", eval: "evaluator" };

function describe(t: FinishedTask | LeaseRow): { kind: TaskKind; text: string } {
  if (t.task_kind === "verify_eval") return { kind: "eval", text: `复核第${t.milestone}轮` };
  if (t.task_kind === "verify_shards") return { kind: "eval", text: "抽检分片" };
  if (t.role === "evaluator") return { kind: "eval", text: `评测第${t.milestone}轮` };
  if (t.role === "actor") return { kind: "play", text: `用第${t.model_round}轮对弈` };
  return { kind: "learn", text: t.task_kind === "import" ? "导入存档" : `学习第${t.model_round}轮` };
}

/** rates 是资源页另取的各台机器最近一次测到的速度，还没取到时传空表。 */
export function machineLanes(d: Pick<RunDetail, "recent_tasks" | "active_leases">, rates: RunTiming["rates"], now: number): Lane[] {
  const start = now - WINDOW_MS;
  const lanes = new Map<string, Lane>();
  const add = (t: FinishedTask | LeaseRow, to: number, open: boolean, wasted: boolean) => {
    const from = Math.max(start, Date.parse(t.leased_at));
    if (to <= from) return;
    const item = describe(t);
    const lane = lanes.get(t.node_id) ?? { id: t.node_id, name: t.node_name, role: KIND_ROLE[item.kind], rate: null, busy: 0, tasks: [] };
    lane.tasks.push({ id: t.id, ...item, from, to, open, wasted });
    lanes.set(t.node_id, lane);
  };
  for (const t of d.recent_tasks ?? []) add(t, Math.min(now, Date.parse(t.completed_at)), false, Boolean(t.wasted));
  for (const t of d.active_leases.toReversed()) add(t, now, true, false);
  for (const lane of lanes.values()) {
    const latest = lane.tasks.reduce((a, b) => (b.open !== a.open ? (b.open ? b : a) : b.to >= a.to ? b : a));
    lane.role = KIND_ROLE[latest.kind];
    const live = d.active_leases.find((l) => l.node_id === lane.id);
    const liveKind = live && describe(live).kind;
    const ran = live ? (Date.parse(live.heartbeat_at) - Date.parse(live.leased_at)) / 1000 : 0;
    lane.rate =
      (lane.role === "actor" && liveKind === "play" && live?.last_sps) ||
      (lane.role === "evaluator" && live && liveKind === "eval" && live.task_kind !== "verify_eval" && live.task_kind !== "verify_shards" && ran > 0 && live.last_games_done / ran) ||
      (rates.find((n) => n.node_id === lane.id && n.role === lane.role)?.rate ?? null);
    lane.tasks.sort((a, b) => a.from - b.from);
    let busy = 0;
    let end = lane.tasks[0].from;
    for (const t of lane.tasks) {
      busy += Math.max(0, t.to - Math.max(end, t.from));
      end = Math.max(end, t.to);
    }
    lane.busy = busy / Math.max(1, now - lane.tasks[0].from);
  }
  return [...lanes.values()].sort((a, b) => ORDER.indexOf(a.role) - ORDER.indexOf(b.role) || (b.rate ?? 0) - (a.rate ?? 0) || a.name.localeCompare(b.name));
}
