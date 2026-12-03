export interface GameCatalogEntry {
  game_id: string;
  display_name: string;
  board_rows: number;
  board_cols: number;
  n_cells: number;
  n_actions: number;
  pass_action: number | null;
  symmetry: string;
  external_protocol: string;
  /** 评测用的外部引擎；null 表示这个棋种没有，只做流程验证 */
  external_engine: "katago" | "rapfi" | "pikafish" | null;
  rule_variants: string[];
  default_arms: string[];
}

export const GAME_CATALOG: GameCatalogEntry[] = [
  {
    game_id: "go9",
    display_name: "围棋 9x9 (Go 9x9)",
    board_rows: 9,
    board_cols: 9,
    n_cells: 81,
    n_actions: 82,
    pass_action: 81,
    symmetry: "d4",
    external_protocol: "gtp",
    external_engine: "katago",
    rule_variants: ["tromp_taylor"],
    default_arms: ["b3c128", "b2c64", "mini"],
  },
  {
    game_id: "gomoku15_multirule",
    display_name: "五子棋 15x15 全规则 (Freestyle / Standard / Renju)",
    board_rows: 15,
    board_cols: 15,
    n_cells: 225,
    n_actions: 225,
    pass_action: null,
    symmetry: "d4",
    external_protocol: "gomocup",
    external_engine: "rapfi",
    rule_variants: ["freestyle", "standard", "renju"],
    default_arms: ["GM15_b6c512", "GM15_b4c384", "GM15_b3c320"],
  },
  {
    game_id: "xiangqi",
    display_name: "中国象棋 10x9 (Xiangqi)",
    board_rows: 10,
    board_cols: 9,
    n_cells: 90,
    n_actions: 2062,
    pass_action: null,
    symmetry: "z2_h",
    external_protocol: "ucci_uci",
    external_engine: "pikafish",
    rule_variants: ["standard"],
    default_arms: ["XQ_b6c512", "XQ_b4c384", "XQ_b3c320"],
  },
  {
    game_id: "othello8",
    display_name: "黑白棋 8x8 (Othello 8x8)",
    board_rows: 8,
    board_cols: 8,
    n_cells: 64,
    n_actions: 65,
    pass_action: 64,
    symmetry: "d4",
    external_protocol: "none",
    external_engine: null,
    rule_variants: ["standard"],
    default_arms: ["b2c64", "mini"],
  },
  {
    game_id: "othello4",
    display_name: "迷你黑白棋 4x4 (Verification)",
    board_rows: 4,
    board_cols: 4,
    n_cells: 16,
    n_actions: 17,
    pass_action: 16,
    symmetry: "d4",
    external_protocol: "none",
    external_engine: null,
    rule_variants: ["standard"],
    default_arms: ["mini"],
  },
];
