// 棋盘规则复盘。纯函数，不依赖页面；绘制在 components/board.tsx。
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

export const isRed = (pc: Cell) => typeof pc === "string" && pc === pc.toUpperCase();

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
export const XQ_FACE: Record<string, string> = {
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
export const CN = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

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

export const GO_LETTERS = "ABCDEFGHJKLMNOPQRST"; // 围棋坐标跳过 I
export const LETTERS = "ABCDEFGHIJKLMNOPQRST";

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

export const emptyFrame = (gameId: string): Frame => buildTimeline(gameId, { moves: [] })!.frames[0];
