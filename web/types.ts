// 接口返回的数据形状。与 src/index.ts 的 getDashboardOverview / getRunDetail / getRunTiming / getRunGames / /api/v1/me 对应。
import type { GameCatalogEntry } from "../src/games";
import type { EvalMatch } from "../src/strength";
import type {
  ApprovalStatus,
  CostCurrency,
  GameLibrary,
  LadderGame,
  LadderPlayer,
  LibraryGame,
  NoticeKind,
  PublicLadder,
  RegistrationMode,
  ServiceSettings,
  TrainingRunRow,
  UserRole,
  VerificationMode,
  WorkerRole,
} from "../src/domain";

export type { CostCurrency, EvalMatch, GameCatalogEntry, GameLibrary, LadderGame, LadderPlayer, LibraryGame, NoticeKind, PublicLadder, RegistrationMode, VerificationMode, WorkerRole };

export interface SampleGame {
  game_id: string;
  opponent: string;
  rule: string;
  result: string;
  tengen_color: string;
  moves: number[];
  moves_uci?: string[];
  /** 象棋：怎么结束的，含义见 LadderGame.ending */
  ending?: string;
}

export interface Rating {
  milestone: number;
  status: string;
  completed_at: string | null;
  matches: EvalMatch[];
}

export interface CostEstimate {
  gpu_hour_rate: number | null;
  currency: CostCurrency;
  basis: string;
  estimated: number | null;
  unpriced_seconds?: number;
}

export interface GpuUsageRow {
  gpu_name: string;
  leases: number;
  seconds: number;
  rate: number | null;
  estimated: number | null;
}

/** 接口返回整行；这里只列出页面用到的字段。 */
export type Run = Pick<
  TrainingRunRow,
  | "id"
  | "title"
  | "game"
  | "arm"
  | "seed"
  | "status"
  | "current_round"
  | "target_rounds"
  | "samples_per_round"
  | "reuse"
  | "total_samples_trained"
  | "milestone_interval"
  | "max_model_lag_rounds"
  | "total_evals"
  | "total_games"
  | "total_rows"
  | "total_flops"
  | "latest_actor_model_sha256"
  | "created_at"
  | "updated_at"
>;
export type RatedRun = Run & { ratings: Rating[] };

export interface ClusterNode {
  id: string;
  node_name: string;
  owner_name: string;
  gpu_name: string | null;
  actor_backend: string | null;
  roles_json: string;
  status: string;
  wait_reason?: string | null;
  current_run_id: string | null;
  current_role: WorkerRole | null;
  last_sps: number;
  actor_sps: number | null;
  learner_round_seconds: number | null;
  evals_contributed: number;
  games_contributed: number;
  last_seen_at: string;
  ladder_game?: string | null;
  ladder_active_games?: number;
}

export interface Contributor {
  user_id: string;
  display_name: string;
  role: UserRole;
  evals_contributed: number;
  games_contributed: number;
  eval_matches_contributed: number;
  gpu_seconds: number;
  active_nodes: number;
}

export interface Notice {
  id: number;
  run_id: string;
  run_title?: string;
  kind: NoticeKind;
  round: number | null;
  body: string;
  author_name: string | null;
  occurred_at: string;
  created_at: string;
}

export interface Overview {
  summary: {
    active_runs: number;
    total_runs: number;
    online_nodes: number;
    total_nodes: number;
    approved_contributors: number;
    live_sps: number;
    total_evals: number;
    total_games: number;
    total_flops: number;
    registration_mode: RegistrationMode;
    board_url: string | null;
    total_gpu_seconds: number;
    cost: CostEstimate;
    streaming_since: string | null;
    server_time: string;
  };
  runs: RatedRun[];
  nodes: ClusterNode[];
  leaderboard: Contributor[];
  games: GameCatalogEntry[];
  notices: Notice[];
  latest_sample: {
    run_id: string;
    run_title: string;
    game: string;
    milestone: number;
    completed_at: string | null;
    record: SampleGame;
  } | null;
}

/** 档案接口里的一轮：只有训练页要用的学习指标和局面来源。 */
export interface RoundMetric {
  telemetry?: ReturnType<typeof import("../src/telemetry").trainingTelemetry>;
  round: number;
  evals_added: number;
  total_evals: number;
  games_added: number;
  rows_added: number;
  samples_trained: number;
  flops_added: number;
  total_flops: number;
  loss_total: number;
  loss_policy: number;
  loss_value: number;
  wall_sec: number;
  shards_ingested: number;
  created_at: string;
}

export interface EvalRow extends Rating {
  checkpoint_key?: string | null;
  id: number;
  evaluator_owner: string | null;
  slices_total?: number;
  slices_done?: number;
  slice_games_done?: number;
  slice_games_total?: number;
}

type Phases = NonNullable<ReturnType<typeof import("../src/telemetry").overviewTelemetry>>["phases"];

/** 放大曲线图时取到的一轮，比档案里的多每轮用时，训练页和资源页共用。 */
export interface ZoomMetric extends RoundMetric {
  telemetry?: (NonNullable<RoundMetric["telemetry"]> & { phases: Phases }) | null;
}

/** 资源页另取：每轮用时，和每台机器每种角色最近一次测到的速度。 */
export interface RunTiming {
  rounds: { round: number; phases: NonNullable<Phases> }[];
  rates: { node_id: string; role: WorkerRole; rate: number }[];
  /** 泳道上的机器最近半小时下公开天梯的时段。旧服务器没有这个字段。 */
  ladder?: import("../src/domain").LadderSpan[];
}

/** 评测留下的样局，按轮次。棋谱页取整条线，棋力页取选中的一轮。 */
export interface RunGames {
  rounds: { milestone: number; completed_at: string | null; games: SampleGame[] }[];
}

/** 棋谱页的一页：从新到旧若干轮，next 是下一页的起点（更早的轮次），没有了为 null。 */
export interface RunGamesPage extends RunGames {
  next: number | null;
}

export interface ShardRow {
  id: string;
  model_round: number;
  evals_spent: number;
  games_count: number;
  rows_count: number;
  status: string;
  quarantine_reason: string | null;
  consumed_in_round: number | null;
  created_at: string;
  node_name: string | null;
}

export interface LeaseRow {
  id: string;
  node_id: string;
  role: WorkerRole;
  task_kind?: string | null;
  status: string;
  model_round: number | null;
  milestone: number | null;
  last_evals_done: number;
  last_games_done: number;
  last_sps: number;
  /** 按分配的开局组数算的总盘数；旧格式的评测没有 */
  opening_games?: number | null;
  /** 并行切片评测时的对手里程碑轮次 */
  opponent_milestone?: number | null;
  leased_at: string;
  heartbeat_at: string;
  node_name: string;
}

/** 最近半小时结束的一个任务 */
export interface FinishedTask {
  id: string;
  node_id: string;
  node_name: string;
  role: WorkerRole;
  task_kind: string | null;
  model_round: number | null;
  milestone: number | null;
  opponent_milestone?: number | null;
  leased_at: string;
  completed_at: string;
  /** 失败、超时，或交来的棋谱被隔离 */
  wasted: number;
}

export interface RunDetail {
  supply?: import("../src/dispatch").Supply;
  run: Run & {import_round?:number|null; import_rows?:number|null; import_samples?:number|null};
  metrics: RoundMetric[];
  evals: EvalRow[];
  recent_shards: ShardRow[];
  active_leases: LeaseRow[];
  recent_tasks?: FinishedTask[];
  notices: Notice[];
  usage: {
    lease_seconds: number;
    breakdown: { role: WorkerRole; status: string; leases: number; seconds: number }[];
    by_gpu?: GpuUsageRow[];
    cost: CostEstimate;
  };
}

export interface Me {
  user: {
    id: string;
    email: string;
    name: string;
    role: UserRole;
    approval_status: ApprovalStatus;
    can_learn: boolean;
    can_evaluate: boolean;
    verification_reason: string | null;
    allowed_roles: WorkerRole[];
    evals_contributed: number;
    games_contributed: number;
    eval_matches_contributed: number;
    gpu_seconds: number;
  };
  registration_mode: RegistrationMode;
  nodes: ClusterNode[];
  keys: {
    id: string;
    name: string | null;
    start: string | null;
    /** JSON 字符串，用 isAdminKey 判断是不是管理密钥 */
    permissions: string | null;
    expiresAt: string | null;
    createdAt: string;
    lastRequest: string | null;
  }[];
}

export interface AuthMeta {
  registration_mode: RegistrationMode;
  providers: string[];
  bootstrap_pending: boolean;
  email_verification_required?: boolean;
}

export interface Invite {
  code: string;
  note: string;
  grants_learn: number;
  max_uses: number;
  used_count: number;
  created_at: string;
}

export interface AdminUser {
  id: string;
  email: string;
  display_name: string;
  role: UserRole;
  approval_status: ApprovalStatus;
  can_learn: number;
  can_evaluate: number;
  verification_reason: string | null;
  verification_review: string | null;
  verification_node: string | null;
  evals_contributed: number;
  created_at: string;
}

/** 管理状态里的训练线是整行（r.*），这里多列出管理页要改的几项。 */
export type AdminRun = Run &
  Pick<TrainingRunRow, "priority" | "config_overrides_json" | "latest_resume_round" | "config_patched_at"> & {
    verification_pause_reason: string | null;
    restore_blocked: number;
    import_pending: number;
  };

export interface AdminState {
  settings: ServiceSettings;
  users: AdminUser[];
  invites: Invite[];
  gate: { opened_at: string | null; reason: string | null };
  blocked_evaluations: { id: number; title: string; milestone: number; rejection_reason: string }[];
  runs: AdminRun[];
  /** admin_roles_json：管理员限定的角色（JSON 数组），null 为不限 */
  nodes: (ClusterNode & { verification_reason: string | null; verification_review: string | null; self_check_failure: string | null; admin_roles_json: string | null })[];
  comparisons: { run_id: string; title: string; node_id: string; games: number; p: number; threshold: number }[];
  disputes: { id: number; title: string; milestone: number; repeat_p: number; first_matches: string; second_matches: string;
    first_node: string; second_node: string }[];
  budget_probes?: {
    id: number;
    run_id: string;
    epoch: number;
    milestone: number;
    from_evals: number;
    to_evals: number;
    status: string;
    node_id: string | null;
    pairs: number;
    games: number | null;
    wins: number | null;
    draws: number | null;
    losses: number | null;
    score: number | null;
    paired_se: number | null;
    paired_lcb95: number | null;
    wilson_lcb95: number | null;
    promoted: number;
    wall_sec: number | null;
    reason: string | null;
    created_at: string;
    completed_at: string | null;
  }[];
}

/** GET /api/v1/admin/audit 的一条，新的在前。 */
export interface AuditEntry {
  id: number;
  actor_user_id: string | null;
  actor_name: string | null;
  actor_key_id: string | null;
  actor_key_name: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  detail_json: string | null;
  created_at: string;
}

/** 天元在公开天梯上下哪几档：current 为 null 表示没设过，天梯机按自己的 --evals 下。 */
export interface LadderTiers {
  game: string;
  current: number[] | null;
  history: { since: string; evals: number[]; created_by: string | null }[];
}

/** GET /api/v1/admin/storage */
export interface StorageFile {
  id: string;
  round: number;
  kind: string;
  size_bytes: number;
  stored_bytes: number | null;
  created_at: string;
  status: string;
  can_delete: boolean;
  protection: string | null;
  breaks_resume: number;
}
export interface StorageRun {
  id: string;
  title: string;
  status: string;
  restore_blocked: number;
  kinds: { kind: string; files: number; bytes: number }[];
  files: StorageFile[];
}
export interface StorageOverview {
  total_bytes: number;
  total_files: number;
  monthly_usd: number;
  ladder_archives: { files: number; bytes: number };
  runs: StorageRun[];
  inventory: { checked_at: string | null; orphan_files: number; orphan_bytes: number };
  orphans: { id: string; object_key: string; size_bytes: number; uploaded_at: string }[];
}

export interface ReplayItem {
  game: string;
  record: SampleGame;
  arm: string;
  milestone: number;
  at: string | null;
  demo: boolean;
  /** 公开天梯的对局写明双方，先手在前；没有时按训练线和轮次推出 */
  players?: [string, string];
}
