// 接口返回的数据形状。与 src/index.ts 的 getDashboardOverview / getRunDetail / /api/v1/me 对应。
import type { GameCatalogEntry } from "../src/games";
import type { EvalMatch } from "../src/strength";
import type {
  ApprovalStatus,
  CostCurrency,
  NoticeKind,
  RegistrationMode,
  ServiceSettings,
  TrainingRunRow,
  UserRole,
  WorkerRole,
} from "../src/domain";

export type { CostCurrency, EvalMatch, GameCatalogEntry, NoticeKind, RegistrationMode, WorkerRole };

export interface SampleGame {
  game_id: string;
  opponent: string;
  rule: string;
  result: string;
  tengen_color: string;
  moves: number[];
  moves_uci?: string[];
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
  | "evals_per_round"
  | "shards_per_round"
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
  roles_json: string;
  status: string;
  current_run_id: string | null;
  current_role: WorkerRole | null;
  last_sps: number;
  evals_contributed: number;
  games_contributed: number;
  last_seen_at: string;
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

export interface RoundMetric {
  round: number;
  evals_added: number;
  total_evals: number;
  games_added: number;
  rows_added: number;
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
  id: number;
  sample_games_json: string | null;
  evaluator_owner: string | null;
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
  role: WorkerRole;
  status: string;
  model_round: number | null;
  milestone: number | null;
  last_evals_done: number;
  last_games_done: number;
  last_sps: number;
  leased_at: string;
  heartbeat_at: string;
  node_name: string;
}

export interface RunDetail {
  run: Run;
  metrics: RoundMetric[];
  evals: EvalRow[];
  recent_shards: ShardRow[];
  active_leases: LeaseRow[];
  notices: Notice[];
  usage: {
    lease_seconds: number;
    breakdown: { role: WorkerRole; status: string; leases: number; seconds: number }[];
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
    createdAt: string;
    lastRequest: string | null;
  }[];
}

export interface AuthMeta {
  registration_mode: RegistrationMode;
  providers: string[];
  bootstrap_pending: boolean;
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
  evals_contributed: number;
  created_at: string;
}

export interface AdminState {
  settings: ServiceSettings;
  users: AdminUser[];
  invites: Invite[];
  runs: Run[];
  nodes: ClusterNode[];
}

// ---------------------------------------------------------------- 页面

export interface ReplayItem {
  game: string;
  record: SampleGame;
  eyebrow: string;
  title: string;
}

export interface Ctx {
  root: HTMLElement;
  /** 当前页面应展示的总览：示例模式下是示例数据。 */
  overview: Overview | null;
  /** 永远是真实服务的总览，接入页和管理页只用它。 */
  real: Overview | null;
  /** undefined = 还没查过，null = 未登录。 */
  me: Me | null | undefined;
  authMeta: AuthMeta | null;
  detail: RunDetail | null;
  detailError: string;
  demo: boolean;
  isAdmin(): boolean;
  demoDetail(id: string): RunDetail;
  replay(item: ReplayItem): void;
  toast(text: string): void;
  refresh(): Promise<void>;
}

export interface View {
  title: string;
  mount(root: HTMLElement, ctx: Ctx, params: { id: string }): void;
  update(root: HTMLElement, ctx: Ctx): void | Promise<void>;
  unmount?(): void;
  /** 返回 false 表示不是本页的动作，交给全局处理。 */
  action?(name: string, el: HTMLElement, ctx: Ctx): boolean | Promise<boolean>;
  change?(name: string, el: HTMLSelectElement, ctx: Ctx): void;
  submit?(name: string, form: HTMLFormElement, ctx: Ctx): Promise<void>;
}
