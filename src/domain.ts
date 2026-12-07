// 领域类型：不依赖 Cloudflare 运行时，Worker 和前端（web/）共用。
export type RegistrationMode = "approval" | "invite" | "open";
export const VERIFICATION_MODES = ["all", "external", "off"] as const;
export type VerificationMode = (typeof VERIFICATION_MODES)[number];
export type ApprovalStatus = "pending" | "approved" | "rejected" | "suspended";
export type UserRole = "admin" | "contributor";
export type WorkerRole = "actor" | "evaluator" | "learner";

/** 管理密钥只能管理，不带任何 worker 角色；领任务的密钥也永远不带这一项。 */
export function isAdminKey(permissionsRaw: unknown): boolean {
  let parsed = permissionsRaw;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return false;
    }
  }
  const admin = (parsed as Record<string, unknown> | null | undefined)?.admin;
  return Array.isArray(admin) && admin.includes("manage");
}

export type CostCurrency = "CNY" | "USD";

export interface ServiceSettings {
  registration_mode: RegistrationMode;
  verification_mode: VerificationMode;
  spot_check_prob: number;
  min_client_version: number;
  /** 兜底每 GPU 小时单价；null 表示未设兜底价。 */
  gpu_hour_rate: number | null;
  /** 按显卡型号（支持精确或子串匹配）设定的每小时单价。 */
  gpu_rates: Record<string, number>;
  cost_currency: CostCurrency;
  cost_basis: string;
  updated_at: string;
}

export const NOTICE_KINDS = [
  "restart",
  "preemption",
  "opening_book",
  "hyperparam",
  "data",
  "eval",
  "note",
] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

export interface UserProfile {
  user_id: string;
  display_name: string;
  role: UserRole;
  approval_status: ApprovalStatus;
  can_learn: number;
  can_evaluate: number;
  verification_reason: string | null;
  invite_code_used: string | null;
  evals_contributed: number;
  games_contributed: number;
  eval_matches_contributed: number;
  gpu_seconds: number;
  created_at: string;
  updated_at: string;
}

export interface TrainingRunRow {
  id: string;
  title: string;
  game: string;
  arm: string;
  worker_driver: string | null;
  seed: number;
  status: "active" | "paused" | "completed" | "archived";
  priority: number;
  current_round: number;
  target_rounds: number;
  samples_per_round: number;
  reuse: number;
  sample_credit: number;
  total_samples_trained: number;
  milestone_interval: number;
  max_model_lag_rounds: number;
  total_evals: number;
  total_games: number;
  total_rows: number;
  total_flops: number;
  latest_actor_model_key: string | null;
  latest_actor_model_sha256: string | null;
  latest_actor_model_size: number | null;
  latest_actor_anchor_key: string | null;
  latest_actor_anchor_sha256: string | null;
  latest_actor_anchor_size: number | null;
  latest_actor_anchor_round: number | null;
  latest_actor_is_delta: number;
  latest_resume_key: string | null;
  latest_resume_sha256: string | null;
  latest_resume_size: number | null;
  epoch: number;
  session_node: string | null;
  session_id: string | null;
  learned_at: string | null;
  round_seconds: number | null;
  rows_per_round: number | null;
  latest_resume_round: number;
  resume_requested_at: string | null;
  config_patched_at: string | null;
  config_overrides_json: string;
  auto_scale_budget?: number;
  budget_changed_round?: number;
  auto_budget_consecutive_k?: number | null;
  auto_budget_max_evals?: number | null;
  auto_budget_probe_pairs?: number | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------- 公开天梯

export interface LadderConditions {
  /** 跑引擎的处理器和显卡 */
  cpu: string;
  gpu: string | null;
  threads: number;
  hash_mb: number;
  openings: number;
  precision?: string;
  symmetry_cache?: boolean;
}

export interface LadderArchive {
  game: string;
  month: string;
  object_key: string;
  sha256: string;
  size_bytes: number;
  game_count: number;
  created_at: string;
  download?: string;
}

export interface LadderLeaseItem {
  lease_id: string;
  first: string;
  second: string;
  opening: number;
  expires_at: string;
}

/** 一台机器连续下公开天梯的一段时间（ladder_activity），资源页的机器泳道用。 */
export interface LadderSpan {
  node_id: string;
  started_at: string;
  /** null 表示还在下 */
  ended_at: string | null;
  /** 还在下时手上的天梯租约数 */
  games: number;
}

export interface LadderPlayer {
  id: string;
  /** 同一引擎的不同算力档位、同一条训练线的不同轮次归在一起 */
  engine: string;
  name: string;
  version: string;
  /** "nodes 1000"、"depth 4" 或 "evals 64" */
  search_limit: string;
  run_id: string | null;
  milestone: number | null;
  details: { author?: string; source?: string; license?: string; method?: string };
  created_at: string;
}

/** 先手方的战绩；用时是每盘平均每步毫秒数之和。 */
export interface LadderPair {
  first: string;
  second: string;
  wins: number;
  draws: number;
  losses: number;
  first_ms: number;
  second_ms: number;
}

export interface PublicLadder {
  game: string;
  conditions: LadderConditions;
  updated_at: string;
  players: LadderPlayer[];
  pairs: LadderPair[];
}

export interface LadderGame {
  first: string;
  second: string;
  opening: number;
  first_score: number;
  /** mate 将死；stalemate 困毙；perpetual_check、perpetual_chase 长将、长捉判负；rules 其他按规则终局，含和棋；resign 认输；illegal_move 走出违规着法判负 */
  ending: string;
  moves: number[];
  first_ms: number;
  second_ms: number;
  played_at: string;
}

/** 公开天梯上一名选手下满这么多盘才算定级。网页据此标“定级中”，Hub 据此决定天元何时换下一代上榜。 */
export const LADDER_MIN_GAMES = 100;

/** 棋谱库里的一盘，从天元（历代内战从较新的权重）一侧记录。 */
export interface LibraryGame {
  id: string;
  run_id: string;
  arm: string | null;
  milestone: number;
  opponent: string;
  /** "nodes 1000" 这样的计算量；权重之间的对局没有 */
  search_limit: string | null;
  first: boolean;
  score: number;
  ending: string;
  opening: number | null;
  rule: string;
  moves: number[];
  at: string;
}

export interface GameLibrary {
  page_size: number;
  /** 当前筛选条件下热表中实际可翻页浏览的棋谱总数（历史总战绩见 tally） */
  available_games?: number;
  /** 按对手汇总，只受结束方式的筛选影响，不受结果和对手影响 */
  tally: { opponent: string; wins: number; draws: number; losses: number }[];
  games: LibraryGame[];
}
