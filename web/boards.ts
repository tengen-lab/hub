// 棋盘规则复盘与 SVG 绘制。纯函数，不依赖页面状态，可直接在 Node 里测试。
// 约定与 engine/crates/tengen-games 一致：
//   围棋 / 五子棋 / 黑白棋：动作 = 行 * 列数 + 列，第 0 行在棋盘上方；停一手 = 格子数。
//   象棋：动作是“以行棋方为视角”的 2062 个 (起点, 终点) 对，黑方着法需要旋转 180° 才是真实坐标。

import type { SampleGame } from "./types";

export type GameKind = "go" | "gomoku" | "xiangqi" | "othello";
export interface GameSpec {
  kind: GameKind;
  rows: number;
  cols: number;
  name: string;
}
/** 围棋类：0 空、1 黑、2 白；象棋：0 空或 FEN 字母（大写为红）。 */
export type Cell = number | string;
export interface Frame {
  cells: Cell[];
  last: number | null;
  /** 每个点是第几手下的（象棋没有） */
  order?: number[];
  /** 象棋：走子的起点 */
  from?: number;
  captured?: string[];
  /** 五子棋：连成的五子 */
  five?: number[] | null;
  flipped?: number[];
  /** 围棋：被提掉的 [黑子, 白子] */
  lost?: number[];
}
export interface Timeline {
  spec: GameSpec;
  frames: Frame[];
  labels: string[];
  broken: number | null;
  total: number;
}
/** 回放只需要着法；其他字段供界面展示。 */
export type MoveRecord = Partial<Pick<SampleGame, "moves" | "moves_uci">>;
type Step = [from: number, to: number];

const EMPTY = 0;
const BLACK = 1;
const WHITE = 2;

export function gameSpec(gameId: string): GameSpec | null {
  const id = String(gameId || "");
  if (id.startsWith("xiangqi")) return { kind: "xiangqi", rows: 10, cols: 9, name: "中国象棋" };
  if (id.startsWith("gomoku")) return { kind: "gomoku", rows: 15, cols: 15, name: "五子棋" };
  const n = Number((id.match(/(\d+)/) || [])[1]);
  if (id.startsWith("othello"))
    return { kind: "othello", rows: n || 8, cols: n || 8, name: `${n || 8} 路黑白棋` };
  if (id.startsWith("go")) return { kind: "go", rows: n || 9, cols: n || 9, name: `${n || 9} 路围棋` };
  return null;
}

const RULE_LABELS: Record<string, string> = {
  freestyle: "Freestyle · 无禁手，长连也算胜",
  standard: "Standard · 恰好五连才算胜",
  renju: "Renju · 黑棋有禁手",
  tromp_taylor: "Tromp–Taylor · 数子",
};

export function ruleLabel(gameId: string, rule: string) {
  const spec = gameSpec(gameId);
  if (spec?.kind === "gomoku" || rule === "tromp_taylor") return RULE_LABELS[rule] || String(rule || "");
  return rule === "standard" ? "标准规则" : String(rule || "");
}

/** 先手在协议里写作 black；象棋的先手是红方。 */
export function sideName(gameId: string, first: boolean) {
  if (gameSpec(gameId)?.kind === "xiangqi") return first ? "红方" : "黑方";
  return first ? "黑棋" : "白棋";
}

// ---------------------------------------------------------------- 象棋着法表

let moveTable: { src: number[]; dst: number[] } | null = null;

export function xiangqiMoveTable() {
  if (moveTable) return moveTable;
  const advisors = (sq: number) => {
    const r = Math.floor(sq / 9);
    const c = sq % 9;
    return r <= 2 && c >= 3 && c <= 5 && (r + c) % 2 === 1;
  };
  const bishops = new Set([2, 6, 18, 22, 26, 38, 42]);
  const src: number[] = [];
  const dst: number[] = [];
  for (let s = 0; s < 90; s++) {
    for (let t = 0; t < 90; t++) {
      if (s === t) continue;
      const dr = Math.abs(Math.floor(t / 9) - Math.floor(s / 9));
      const dc = Math.abs((t % 9) - (s % 9));
      const orth = dr === 0 || dc === 0;
      const knight = (dr === 2 && dc === 1) || (dr === 1 && dc === 2);
      const adv = dr === 1 && dc === 1 && advisors(s) && advisors(t);
      const bish = dr === 2 && dc === 2 && bishops.has(s) && bishops.has(t);
      if (orth || knight || adv || bish) {
        src.push(s);
        dst.push(t);
      }
    }
  }
  moveTable = { src, dst };
  return moveTable;
}

const XQ_START = "rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR";

/** 下标 = 横线 * 9 + 纵线，横线 0 是红方底线，与引擎一致。 */
function xiangqiStart(): Cell[] {
  const cells = new Array<Cell>(90).fill(EMPTY);
  XQ_START.split("/").forEach((row, i) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) f += Number(ch);
      else cells[(9 - i) * 9 + f++] = ch;
    }
  });
  return cells;
}

const isRed = (pc: Cell) => typeof pc === "string" && pc === pc.toUpperCase();

function parseUci(text: string): Step | null {
  const m = /^([a-i])(\d)([a-i])(\d)$/.exec(String(text || ""));
  if (!m) return null;
  return [Number(m[2]) * 9 + m[1].charCodeAt(0) - 97, Number(m[4]) * 9 + m[3].charCodeAt(0) - 97];
}

/** 起点必须是己方棋子、终点不能是己方棋子；否则说明这条记录无法这样解读。 */
function xiangqiWalk(pairs: (Step | null)[]): Step[] {
  const cells = xiangqiStart();
  const steps: Step[] = [];
  for (let i = 0; i < pairs.length; i++) {
    const pr = pairs[i];
    const red = i % 2 === 0;
    if (!pr) break;
    const [from, to] = pr;
    const pc = cells[from];
    if (!pc || isRed(pc) !== red) break;
    if (cells[to] && isRed(cells[to]) === red) break;
    steps.push([from, to]);
    cells[to] = pc;
    cells[from] = EMPTY;
  }
  return steps;
}

/**
 * 记录里的 moves_uci 不一定可信：PyTorch 驱动写的是动作编号，Rust 随机驱动写的是
 * 未旋转的行棋方视角坐标。因此优先用动作编号还原，UCI 只作后备，取能走通最长的一种。
 */
export function decodeXiangqi(record: MoveRecord): Step[] {
  const moves = record.moves || [];
  const uci = record.moves_uci || [];
  const table = xiangqiMoveTable();
  const candidates: (Step | null)[][] = [];
  if (moves.length) {
    candidates.push(
      moves.map((a, i) => {
        if (!(a >= 0 && a < table.src.length)) return null;
        return i % 2 === 0 ? [table.src[a], table.dst[a]] : [89 - table.src[a], 89 - table.dst[a]];
      }),
    );
  }
  if (uci.length) {
    const abs = uci.map(parseUci);
    candidates.push(abs);
    candidates.push(abs.map((p, i) => (p && i % 2 === 1 ? [89 - p[0], 89 - p[1]] : p)));
  }
  let best: Step[] = [];
  for (const c of candidates) {
    const walked = xiangqiWalk(c);
    if (walked.length > best.length) best = walked;
  }
  return best;
}

const XQ_NAME: Record<string, string> = {
  K: "帅",
  A: "仕",
  B: "相",
  N: "马",
  R: "车",
  C: "炮",
  P: "兵",
  k: "将",
  a: "士",
  b: "象",
  n: "马",
  r: "车",
  c: "炮",
  p: "卒",
};
const XQ_FACE: Record<string, string> = {
  K: "帥",
  A: "仕",
  B: "相",
  N: "傌",
  R: "俥",
  C: "炮",
  P: "兵",
  k: "將",
  a: "士",
  b: "象",
  n: "馬",
  r: "車",
  c: "砲",
  p: "卒",
};
const CN = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

/** 中文纵线记谱，如“炮二平五”。 */
export function xiangqiNotation(cells: Cell[], from: number, to: number) {
  const pc = String(cells[from]);
  const red = isRed(pc);
  const num = (n: number) => (red ? CN[n] : String(n));
  const fileNo = (sq: number) => (red ? 9 - (sq % 9) : (sq % 9) + 1);
  const fr = Math.floor(from / 9);
  const tr = Math.floor(to / 9);
  const forward = red ? tr - fr : fr - tr;
  const type = pc.toUpperCase();

  let head = XQ_NAME[pc] + num(fileNo(from));
  if (type !== "A" && type !== "B" && type !== "K") {
    const same = [];
    for (let r = 0; r < 10; r++) if (cells[r * 9 + (from % 9)] === pc) same.push(r);
    if (same.length > 1) {
      if (red) same.reverse(); // 从最靠前的一枚排起
      const i = same.indexOf(fr);
      const tags = same.length === 2 ? ["前", "后"] : same.length === 3 ? ["前", "中", "后"] : CN.slice(1);
      head = tags[i] + XQ_NAME[pc];
    }
  }
  if (forward === 0) return `${head}平${num(fileNo(to))}`;
  const verb = forward > 0 ? "进" : "退";
  const slanted = type === "N" || type === "B" || type === "A";
  return head + verb + (slanted ? num(fileNo(to)) : num(Math.abs(forward)));
}

// ---------------------------------------------------------------- 围棋 / 黑白棋

function neighbours(sq: number, rows: number, cols: number) {
  const r = Math.floor(sq / cols);
  const c = sq % cols;
  const out: number[] = [];
  if (r > 0) out.push(sq - cols);
  if (r < rows - 1) out.push(sq + cols);
  if (c > 0) out.push(sq - 1);
  if (c < cols - 1) out.push(sq + 1);
  return out;
}

function groupAt(cells: number[], sq: number, rows: number, cols: number) {
  const color = cells[sq];
  const seen = new Set([sq]);
  const stack = [sq];
  let liberties = 0;
  while (stack.length) {
    for (const n of neighbours(stack.pop()!, rows, cols)) {
      if (cells[n] === EMPTY) liberties++;
      else if (cells[n] === color && !seen.has(n)) {
        seen.add(n);
        stack.push(n);
      }
    }
  }
  return { stones: [...seen], liberties };
}

/** 落子并提子；允许多子自杀（Tromp–Taylor）。返回被提掉的数量 [黑子, 白子]。 */
export function goPlay(cells: number[], sq: number, color: number, rows: number, cols: number) {
  cells[sq] = color;
  const lost = [0, 0];
  for (const n of neighbours(sq, rows, cols)) {
    if (cells[n] !== EMPTY && cells[n] !== color) {
      const g = groupAt(cells, n, rows, cols);
      if (g.liberties === 0) {
        lost[cells[n] - 1] += g.stones.length;
        for (const s of g.stones) cells[s] = EMPTY;
      }
    }
  }
  const own = groupAt(cells, sq, rows, cols);
  if (own.liberties === 0) {
    lost[color - 1] += own.stones.length;
    for (const s of own.stones) cells[s] = EMPTY;
  }
  return lost;
}

export function othelloFlips(cells: number[], sq: number, color: number, rows: number, cols: number) {
  const flips: number[] = [];
  if (cells[sq] !== EMPTY) return flips;
  const r0 = Math.floor(sq / cols);
  const c0 = sq % cols;
  for (let dr = -1; dr <= 1; dr++) {
    for (let dc = -1; dc <= 1; dc++) {
      if (!dr && !dc) continue;
      const ray: number[] = [];
      let r = r0 + dr;
      let c = c0 + dc;
      while (r >= 0 && r < rows && c >= 0 && c < cols) {
        const v = cells[r * cols + c];
        if (v === EMPTY) break;
        if (v === color) {
          flips.push(...ray);
          break;
        }
        ray.push(r * cols + c);
        r += dr;
        c += dc;
      }
    }
  }
  return flips;
}

export function othelloStart(rows: number, cols: number) {
  const cells = new Array<number>(rows * cols).fill(EMPTY);
  const r = rows / 2;
  const c = cols / 2;
  cells[(r - 1) * cols + c] = BLACK;
  cells[r * cols + c - 1] = BLACK;
  cells[(r - 1) * cols + c - 1] = WHITE;
  cells[r * cols + c] = WHITE;
  return cells;
}

// ---------------------------------------------------------------- 坐标

const GO_LETTERS = "ABCDEFGHJKLMNOPQRST"; // 围棋坐标跳过 I
const LETTERS = "ABCDEFGHIJKLMNOPQRST";

export function coordLabel(spec: GameSpec, sq: number) {
  const r = Math.floor(sq / spec.cols);
  const c = sq % spec.cols;
  if (spec.kind === "othello") return LETTERS[c].toLowerCase() + (r + 1);
  return (spec.kind === "go" ? GO_LETTERS : LETTERS)[c] + (spec.rows - r);
}

function findFive(cells: number[], sq: number, rows: number, cols: number) {
  const color = cells[sq];
  const r0 = Math.floor(sq / cols);
  const c0 = sq % cols;
  for (const [dr, dc] of [
    [0, 1],
    [1, 0],
    [1, 1],
    [1, -1],
  ]) {
    const run = [sq];
    for (const dir of [1, -1]) {
      let r = r0 + dr * dir;
      let c = c0 + dc * dir;
      while (r >= 0 && r < rows && c >= 0 && c < cols && cells[r * cols + c] === color) {
        if (dir === 1) run.push(r * cols + c);
        else run.unshift(r * cols + c);
        r += dr * dir;
        c += dc * dir;
      }
    }
    if (run.length >= 5) return run;
  }
  return null;
}

// ---------------------------------------------------------------- 复盘

/**
 * 把一条记录展开成逐手局面。frames[0] 是开局，frames[i] 是第 i 手之后。
 * broken 不为空表示记录从该手起无法按规则还原，后面的手数不会被编造出来。
 */
export function buildTimeline(gameId: string, record: MoveRecord): Timeline | null {
  const spec = gameSpec(gameId);
  if (!spec) return null;
  const moves = record.moves || [];
  const total = Math.max(moves.length, (record.moves_uci || []).length);
  const labels: string[] = [];
  const frames: Frame[] = [];
  let broken: number | null = null;

  if (spec.kind === "xiangqi") {
    const cells = xiangqiStart();
    frames.push({ cells: cells.slice(), last: null, captured: [] });
    const captured: string[] = [];
    for (const [from, to] of decodeXiangqi(record)) {
      labels.push(xiangqiNotation(cells, from, to));
      if (cells[to]) captured.push(String(cells[to]));
      cells[to] = cells[from];
      cells[from] = EMPTY;
      frames.push({ cells: cells.slice(), last: to, from, captured: captured.slice() });
    }
    if (labels.length < total) broken = labels.length + 1;
    return { spec, frames, labels, broken, total };
  }

  const { rows, cols, kind } = spec;
  const n = rows * cols;
  const cells = kind === "othello" ? othelloStart(rows, cols) : new Array<number>(n).fill(EMPTY);
  const order = new Array<number>(n).fill(0);
  const lost = [0, 0];
  frames.push({ cells: cells.slice(), order: order.slice(), last: null, lost: [0, 0] });
  for (let i = 0; i < moves.length; i++) {
    const sq = moves[i];
    const color = i % 2 === 0 ? BLACK : WHITE;
    let last: number | null = null;
    let five: number[] | null = null;
    let flipped: number[] = [];
    if (sq === n && kind !== "gomoku") {
      labels.push("停一手");
    } else {
      if (!Number.isInteger(sq) || sq < 0 || sq >= n || cells[sq] !== EMPTY) {
        broken = i + 1;
        break;
      }
      if (kind === "othello") {
        flipped = othelloFlips(cells, sq, color, rows, cols);
        if (!flipped.length) {
          broken = i + 1;
          break;
        }
        cells[sq] = color;
        for (const f of flipped) cells[f] = color;
      } else if (kind === "go") {
        const d = goPlay(cells, sq, color, rows, cols);
        lost[0] += d[0];
        lost[1] += d[1];
      } else {
        cells[sq] = color;
        five = findFive(cells, sq, rows, cols);
      }
      order[sq] = i + 1;
      last = sq;
      labels.push(coordLabel(spec, sq));
    }
    frames.push({ cells: cells.slice(), order: order.slice(), last, five, flipped, lost: lost.slice() });
  }
  return { spec, frames, labels, broken, total };
}

// ---------------------------------------------------------------- SVG

const STARS: Record<number, [number, number][]> = {
  9: [
    [2, 2],
    [2, 6],
    [6, 2],
    [6, 6],
  ],
  13: [
    [3, 3],
    [3, 9],
    [9, 3],
    [9, 9],
  ],
  15: [
    [3, 3],
    [3, 11],
    [11, 3],
    [11, 11],
  ],
  19: [
    [3, 3],
    [3, 9],
    [3, 15],
    [9, 3],
    [9, 15],
    [15, 3],
    [15, 9],
    [15, 15],
  ],
};

let uid = 0;

function stoneDefs(id: string) {
  return (
    `<defs><radialGradient id="${id}b" cx="36%" cy="30%" r="75%"><stop offset="0" stop-color="#5a5752"/><stop offset=".45" stop-color="#24221f"/><stop offset="1" stop-color="#0c0b0a"/></radialGradient>` +
    `<radialGradient id="${id}w" cx="36%" cy="30%" r="80%"><stop offset="0" stop-color="#fffefa"/><stop offset=".6" stop-color="#f1ede1"/><stop offset="1" stop-color="#cfc8b6"/></radialGradient></defs>`
  );
}

function stone(id: string, x: number, y: number, r: number, color: Cell) {
  return (
    `<ellipse class="bd-shadow" cx="${x + r * 0.08}" cy="${y + r * 0.14}" rx="${r}" ry="${r}"/>` +
    `<circle cx="${x}" cy="${y}" r="${r}" fill="url(#${id}${color === BLACK ? "b" : "w"})"/>`
  );
}

/**
 * opts.numbers 显示手数；opts.coords 显示坐标；opts.label 无障碍描述。
 */
export function boardSvg(
  spec: GameSpec,
  frame: Frame,
  opts: { numbers?: boolean; coords?: boolean; label?: string } = {},
) {
  const id = `bd${++uid}`;
  const C = 40;
  const coords = opts.coords !== false;
  const pad = coords ? 44 : 30;
  const out: string[] = [];
  const onCells = spec.kind === "othello";
  const w = (onCells ? spec.cols : spec.cols - 1) * C + pad * 2;
  const h = (onCells ? spec.rows : spec.rows - 1) * C + pad * 2;
  const X = (c: number) => pad + c * C + (onCells ? C / 2 : 0);
  const Y = (r: number) => pad + r * C + (onCells ? C / 2 : 0);
  const line = (x1: number, y1: number, x2: number, y2: number, cls = "bd-line") =>
    `<line class="${cls}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;
  const text = (x: number, y: number, s: string | number, cls: string, size: number) =>
    `<text class="${cls}" x="${x}" y="${y}" font-size="${size}" text-anchor="middle" dominant-baseline="central">${s}</text>`;

  out.push(stoneDefs(id));
  out.push(`<rect class="bd-wood" width="${w}" height="${h}"/>`);

  if (spec.kind === "xiangqi") {
    const R = (rank: number) => Y(9 - rank);
    out.push(
      `<rect class="bd-frame" x="${pad - 5}" y="${pad - 5}" width="${w - 2 * pad + 10}" height="${h - 2 * pad + 10}"/>`,
    );
    for (let r = 0; r < 10; r++) out.push(line(X(0), Y(r), X(8), Y(r)));
    for (let c = 0; c < 9; c++) {
      if (c === 0 || c === 8) out.push(line(X(c), Y(0), X(c), Y(9)));
      else out.push(line(X(c), Y(0), X(c), Y(4)), line(X(c), Y(5), X(c), Y(9)));
    }
    for (const t of [0, 7]) out.push(line(X(3), Y(t), X(5), Y(t + 2)), line(X(5), Y(t), X(3), Y(t + 2)));
    // 炮位与兵位的角标
    const marks = [
      [2, 1],
      [2, 7],
      [7, 1],
      [7, 7],
      [3, 0],
      [3, 2],
      [3, 4],
      [3, 6],
      [3, 8],
      [6, 0],
      [6, 2],
      [6, 4],
      [6, 6],
      [6, 8],
    ];
    for (const [r, c] of marks) {
      for (const sx of [-1, 1]) {
        if ((c === 0 && sx < 0) || (c === 8 && sx > 0)) continue;
        for (const sy of [-1, 1]) {
          const x = X(c) + sx * 4;
          const y = Y(r) + sy * 4;
          out.push(`<path class="bd-line" fill="none" d="M${x + sx * 6} ${y}H${x}V${y + sy * 6}"/>`);
        }
      }
    }
    out.push(
      text(X(2), Y(4) + C / 2, "楚　河", "bd-river", 22),
      text(X(6), Y(4) + C / 2, "漢　界", "bd-river", 22),
    );
    if (coords) {
      for (let c = 0; c < 9; c++) {
        out.push(text(X(c), 13, String(c + 1), "bd-coord", 12));
        out.push(text(X(c), h - 13, CN[9 - c], "bd-coord", 12));
      }
    }
    if (frame.from != null) {
      const x = X(frame.from % 9);
      const y = R(Math.floor(frame.from / 9));
      out.push(`<rect class="bd-from" x="${x - 13}" y="${y - 13}" width="26" height="26"/>`);
    }
    frame.cells.forEach((pc, sq) => {
      if (!pc) return;
      const x = X(sq % 9);
      const y = R(Math.floor(sq / 9));
      const red = isRed(pc);
      out.push(
        `<g class="bd-piece ${red ? "is-red" : "is-black"}"><circle class="bd-shadow" cx="${x + 1.2}" cy="${y + 2.4}" r="17.6"/>` +
          `<circle class="bd-disc" cx="${x}" cy="${y}" r="17.4"/><circle class="bd-ring" cx="${x}" cy="${y}" r="14.2"/>${text(
            x,
            y + 0.5,
            XQ_FACE[pc],
            "bd-glyph",
            20,
          )}${sq === frame.last ? `<circle class="bd-last-ring" cx="${x}" cy="${y}" r="18.4"/>` : ""}</g>`,
      );
    });
  } else {
    if (onCells) {
      out.push(
        `<rect class="bd-felt" x="${pad}" y="${pad}" width="${spec.cols * C}" height="${spec.rows * C}"/>`,
      );
      for (let i = 0; i <= spec.rows; i++) out.push(line(pad, pad + i * C, w - pad, pad + i * C));
      for (let i = 0; i <= spec.cols; i++) out.push(line(pad + i * C, pad, pad + i * C, h - pad));
      if (spec.rows === 8)
        for (const r of [2, 6])
          for (const c of [2, 6])
            out.push(`<circle class="bd-star" cx="${pad + c * C}" cy="${pad + r * C}" r="3"/>`);
    } else {
      for (let r = 0; r < spec.rows; r++) out.push(line(X(0), Y(r), X(spec.cols - 1), Y(r)));
      for (let c = 0; c < spec.cols; c++) out.push(line(X(c), Y(0), X(c), Y(spec.rows - 1)));
      out.push(
        `<rect class="bd-frame" x="${X(0)}" y="${Y(0)}" width="${(spec.cols - 1) * C}" height="${(spec.rows - 1) * C}"/>`,
      );
      for (const [r, c] of STARS[spec.rows] || [])
        out.push(`<circle class="bd-star" cx="${X(c)}" cy="${Y(r)}" r="3.4"/>`);
      const mid = (spec.rows - 1) / 2; // 天元
      out.push(`<circle class="bd-star" cx="${X(mid)}" cy="${Y(mid)}" r="4.6"/>`);
    }
    if (coords) {
      for (let c = 0; c < spec.cols; c++) {
        const s = spec.kind === "go" ? GO_LETTERS[c] : onCells ? LETTERS[c].toLowerCase() : LETTERS[c];
        out.push(text(X(c), onCells ? 24 : 15, s, "bd-coord", 12));
        if (!onCells) out.push(text(X(c), h - 14, s, "bd-coord", 12));
      }
      for (let r = 0; r < spec.rows; r++) {
        const s = String(onCells ? r + 1 : spec.rows - r);
        out.push(text(onCells ? 24 : 15, Y(r), s, "bd-coord", 12));
        if (!onCells) out.push(text(w - 15, Y(r), s, "bd-coord", 12));
      }
    }
    const radius = onCells ? C * 0.42 : C * 0.475;
    const marks: string[] = []; // 手数和标记画在连五线之上
    frame.cells.forEach((v, sq) => {
      if (!v) return;
      const x = X(sq % spec.cols);
      const y = Y(Math.floor(sq / spec.cols));
      out.push(stone(id, x, y, radius, v));
      const ink = v === BLACK ? "on-black" : "on-white";
      const num = opts.numbers && frame.order ? frame.order[sq] : 0;
      if (num)
        marks.push(
          text(x, y + 0.5, num, `bd-num ${ink}${sq === frame.last ? " is-last" : ""}`, num > 99 ? 13 : 15),
        );
      else if (sq === frame.last) marks.push(`<circle class="bd-last" cx="${x}" cy="${y}" r="5.4"/>`);
      else if (frame.flipped?.includes(sq)) marks.push(`<circle class="bd-flip" cx="${x}" cy="${y}" r="3"/>`);
    });
    if (frame.five) {
      const a = frame.five[0];
      const b = frame.five[frame.five.length - 1];
      out.push(
        line(
          X(a % spec.cols),
          Y(Math.floor(a / spec.cols)),
          X(b % spec.cols),
          Y(Math.floor(b / spec.cols)),
          "bd-five",
        ),
      );
    }
    out.push(...marks);
  }
  return `<svg class="board board-${spec.kind}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${opts.label || `${spec.name}棋盘`}">${out.join(
    "",
  )}</svg>`;
}

/** 给空状态和首页用的空棋盘。 */
export function emptyFrame(gameId: string): Frame {
  return buildTimeline(gameId, { moves: [] })!.frames[0];
}
