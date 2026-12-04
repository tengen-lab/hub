// 象棋规则里页面和服务端都要用的部分：动作表、初始局面，以及一盘棋是怎么结束的。
// 约定与 engine/crates/tengen-games 一致：下标 = 横线 * 9 + 纵线，横线 0 是红方底线；动作以行棋方为视角，黑方要旋转 180°。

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

/** 空格是 0，棋子是 FEN 字母，大写为红。 */
export type XiangqiCell = string | 0;

export function xiangqiStart(): XiangqiCell[] {
  const cells = new Array<XiangqiCell>(90).fill(0);
  "rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR".split("/").forEach((row, i) => {
    let f = 0;
    for (const ch of row) {
      if (/\d/.test(ch)) f += Number(ch);
      else cells[(9 - i) * 9 + f++] = ch;
    }
  });
  return cells;
}

const red = (pc: string) => pc < "a";
const on = (r: number, c: number) => r >= 0 && r < 10 && c >= 0 && c < 9;
const ORTH = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

function inCheck(cells: XiangqiCell[], side: boolean): boolean {
  const king = cells.indexOf(side ? "K" : "k");
  if (king < 0) return true;
  const kr = Math.floor(king / 9);
  const kc = king % 9;
  const enemy = (pc: XiangqiCell, type: string) => pc === (side ? type.toLowerCase() : type);
  for (const [dr, dc] of ORTH) {
    let seen = 0;
    for (let r = kr + dr, c = kc + dc; on(r, c); r += dr, c += dc) {
      const pc = cells[r * 9 + c];
      if (!pc) continue;
      seen++;
      if (seen === 1 && (enemy(pc, "R") || (dc === 0 && enemy(pc, "K")))) return true;
      if (seen === 2) {
        if (enemy(pc, "C")) return true;
        break;
      }
    }
  }
  // 马从斜前方来，蹩马腿的格子紧挨着将的斜角
  for (const [dr, dc] of DIAG) {
    if (!on(kr + dr, kc + dc) || cells[(kr + dr) * 9 + kc + dc]) continue;
    for (const [r, c] of [[kr + 2 * dr, kc + dc], [kr + dr, kc + 2 * dc]]) if (on(r, c) && enemy(cells[r * 9 + c], "N")) return true;
  }
  const front = side ? 1 : -1;
  return [[kr + front, kc], [kr, kc - 1], [kr, kc + 1]].some(([r, c]) => on(r, c) && enemy(cells[r * 9 + c], "P"));
}

function* targets(cells: XiangqiCell[], from: number): Generator<number> {
  const pc = cells[from] as string;
  const side = red(pc);
  const r0 = Math.floor(from / 9);
  const c0 = from % 9;
  const free = (r: number, c: number) => {
    const to = on(r, c) ? cells[r * 9 + c] : undefined;
    return to !== undefined && (!to || red(to) !== side);
  };
  const home = (r: number) => (side ? r : 9 - r);
  const type = pc.toUpperCase();
  if (type === "R" || type === "C") {
    for (const [dr, dc] of ORTH) {
      let jumped = false;
      for (let r = r0 + dr, c = c0 + dc; on(r, c); r += dr, c += dc) {
        const there = cells[r * 9 + c];
        if (type === "R") {
          if (free(r, c)) yield r * 9 + c;
          if (there) break;
        } else if (!jumped) {
          if (there) jumped = true;
          else yield r * 9 + c;
        } else if (there) {
          if (free(r, c)) yield r * 9 + c;
          break;
        }
      }
    }
  } else if (type === "N") {
    for (const [dr, dc] of ORTH) {
      if (!on(r0 + dr, c0 + dc) || cells[(r0 + dr) * 9 + c0 + dc]) continue;
      for (const side of [-1, 1]) {
        const r = r0 + 2 * dr + (dr ? 0 : side);
        const c = c0 + 2 * dc + (dc ? 0 : side);
        if (free(r, c)) yield r * 9 + c;
      }
    }
  } else if (type === "P") {
    if (free(r0 + (side ? 1 : -1), c0)) yield (r0 + (side ? 1 : -1)) * 9 + c0;
    if (home(r0) >= 5) for (const dc of [-1, 1]) if (free(r0, c0 + dc)) yield r0 * 9 + c0 + dc;
  } else if (type === "B") {
    for (const [dr, dc] of DIAG) {
      const r = r0 + 2 * dr;
      if (free(r, c0 + 2 * dc) && home(r) <= 4 && !cells[(r0 + dr) * 9 + c0 + dc]) yield r * 9 + c0 + 2 * dc;
    }
  } else {
    for (const [dr, dc] of type === "K" ? ORTH : DIAG) {
      const c = c0 + dc;
      if (free(r0 + dr, c) && home(r0 + dr) <= 2 && c >= 3 && c <= 5) yield (r0 + dr) * 9 + c;
    }
  }
}

function hasLegalMove(cells: XiangqiCell[], side: boolean): boolean {
  for (let from = 0; from < 90; from++) {
    const pc = cells[from];
    if (!pc || red(pc) !== side) continue;
    for (const to of targets(cells, from)) {
      const taken = cells[to];
      cells[to] = pc;
      cells[from] = 0;
      const safe = !inCheck(cells, side);
      cells[from] = pc;
      cells[to] = taken;
      if (safe) return true;
    }
  }
  return false;
}

/** 分出胜负的棋是怎么结束的；和棋，或者这份着法推不出原因时是 rules。胜负本身以记录为准。 */
export type XiangqiEnding = "mate" | "stalemate" | "perpetual_check" | "perpetual_chase" | "rules";

export function xiangqiEnding(moves: number[], firstScore: number): XiangqiEnding {
  if (firstScore !== 0 && firstScore !== 1) return "rules";
  const table = xiangqiMoveTable();
  const cells = xiangqiStart();
  const positions = [cells.join("")];
  /** 第 i 手之后，对方是不是正被将军 */
  const checks = [false];
  for (let i = 0; i < moves.length; i++) {
    const side = i % 2 === 0;
    const [from, to] = [table.src[moves[i]], table.dst[moves[i]]].map((sq) => (side ? sq : 89 - sq));
    const pc = cells[from];
    if (!pc || red(pc) !== side) return "rules";
    cells[to] = pc;
    cells[from] = 0;
    positions.push(cells.join(""));
    checks.push(inCheck(cells, !side));
  }
  const n = moves.length;
  const toMove = n % 2 === 0;
  const loser = firstScore === 0;
  if (toMove === loser && !hasLegalMove(cells, loser)) return checks[n] ? "mate" : "stalemate";
  const earlier = positions.flatMap((p, i) => (i < n && i % 2 === n % 2 && p === positions[n] ? [i] : []));
  if (earlier.length < 2) return "rules";
  // 判负的一方在最近一个循环里步步将军就是长将，否则是长捉
  for (let i = earlier.at(-1)! + 1; i <= n; i++) if ((i % 2 === 1) === loser && !checks[i]) return "perpetual_chase";
  return "perpetual_check";
}
