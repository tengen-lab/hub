// 棋谱回放：步进、播放、拖动、着法表、键盘。
import { boardSvg, buildTimeline, ruleLabel, sideName, type Timeline } from "./boards";
import type { ReplayItem, SampleGame } from "./types";
import { esc } from "./util";

const RESULT: Record<string, [string, string]> = {
  win: ["胜", "ok"],
  loss: ["负", "bad"],
  draw: ["和", "mute"],
};
const SPEEDS = [1200, 650, 250];
const OPPONENT: Record<string, string> = {
  rust_rollout_baseline: "随机落子（流程测试）",
  untrained_init: "未训练的初始网络",
};

export const opponentName = (o: string) => OPPONENT[o] || o || "未注明";
export const resultText = (rec: SampleGame) => (RESULT[rec.result] || [rec.result || "未知"])[0];

interface Playing {
  game: string;
  rec: SampleGame;
  tl: Timeline;
  ply: number;
  timer: number;
  speed: number;
}

let dlg: HTMLDialogElement;
let cur: Playing;
const $ = <T extends HTMLElement>(sel: string) => dlg.querySelector<T>(sel)!;

function shell() {
  dlg = document.createElement("dialog");
  dlg.className = "theater";
  dlg.setAttribute("aria-labelledby", "th-title");
  dlg.innerHTML =
    '<div class="th-stage"><div class="th-board" id="th-board"></div>' +
    '<div class="th-controls"><input type="range" id="th-range" min="0" value="0" aria-label="拖动到任意一手">' +
    '<div class="th-buttons"><button data-th="first" aria-label="回到开局">|‹</button><button data-th="prev" aria-label="上一手">‹</button>' +
    '<button data-th="play" class="th-play" aria-label="播放">播放</button>' +
    '<button data-th="next" aria-label="下一手">›</button><button data-th="last" aria-label="跳到终局">›|</button>' +
    '<output class="num" id="th-ply"></output></div></div></div>' +
    '<aside class="th-side"><div class="th-head"><div><p class="th-eyebrow" id="th-eyebrow"></p><h2 id="th-title"></h2></div><button data-th="close" class="th-close" aria-label="关闭回放">关闭</button></div>' +
    '<dl class="th-meta" id="th-meta"></dl><p class="th-broken" id="th-broken" hidden></p>' +
    '<div class="th-opts"><label id="th-num-wrap"><input type="checkbox" id="th-num"> 显示手数</label><label><input type="checkbox" id="th-coord" checked> 坐标</label>' +
    '<button data-th="speed" class="link" id="th-speed"></button></div>' +
    '<ol class="th-moves num" id="th-moves"></ol>' +
    '<p class="th-keys">← → 逐手　Home End 首尾　空格 播放　Esc 关闭</p></aside>';
  document.body.appendChild(dlg);
  dlg.addEventListener("click", (ev) => {
    if (ev.target === dlg) return dlg.close();
    const b = (ev.target as Element).closest<HTMLElement>("[data-th]");
    if (b) return act(b.dataset.th!);
    const mv = (ev.target as Element).closest<HTMLElement>("[data-ply]");
    if (mv) {
      stop();
      go(Number(mv.dataset.ply));
    }
  });
  $("#th-range").addEventListener("input", (ev) => {
    stop();
    go(Number((ev.target as HTMLInputElement).value));
  });
  for (const id of ["th-num", "th-coord"]) $(`#${id}`).addEventListener("change", paint);
  dlg.addEventListener("keydown", (ev) => {
    const map: Record<string, string> = { ArrowLeft: "prev", ArrowRight: "next", Home: "first", End: "last" };
    if (map[ev.key]) {
      ev.preventDefault();
      act(map[ev.key]);
    } else if (ev.key === " " && !(ev.target as Element).closest("button, input")) {
      ev.preventDefault();
      act("play");
    }
  });
  dlg.addEventListener("close", stop);
}

function stop() {
  if (!cur?.timer) return;
  clearInterval(cur.timer);
  cur.timer = 0;
  paintPlay();
}
function start() {
  if (cur.ply >= cur.tl.frames.length - 1) cur.ply = 0;
  cur.timer = window.setInterval(() => {
    if (cur.ply >= cur.tl.frames.length - 1) return stop();
    go(cur.ply + 1);
  }, SPEEDS[cur.speed]);
  paint();
  paintPlay();
}
function paintPlay() {
  const b = $(".th-play");
  b.textContent = cur.timer ? "暂停" : "播放";
  b.setAttribute("aria-label", b.textContent);
  $("#th-speed").textContent = `速度：${["慢", "中", "快"][cur.speed]}`;
}

function act(name: string) {
  if (name === "close") return dlg.close();
  if (name === "play") return cur.timer ? stop() : start();
  if (name === "speed") {
    cur.speed = (cur.speed + 1) % SPEEDS.length;
    if (cur.timer) {
      clearInterval(cur.timer);
      cur.timer = 0;
      start();
    } else paintPlay();
    return;
  }
  stop();
  const end = cur.tl.frames.length - 1;
  const to: Record<string, number> = { first: 0, prev: cur.ply - 1, next: cur.ply + 1, last: end };
  go(to[name] ?? cur.ply);
}

function go(ply: number) {
  cur.ply = Math.max(0, Math.min(cur.tl.frames.length - 1, ply));
  paint();
}

function paint() {
  const { tl, ply, rec, game } = cur;
  const frame = tl.frames[ply];
  const end = tl.frames.length - 1;
  const label = `${tl.spec.name}，第 ${ply} 手${ply ? `，${sideName(game, ply % 2 === 1)} ${tl.labels[ply - 1]}` : "，开局"}`;
  $("#th-board").innerHTML = boardSvg(tl.spec, frame, {
    numbers: $<HTMLInputElement>("#th-num").checked,
    coords: $<HTMLInputElement>("#th-coord").checked,
    label,
  });
  const range = $<HTMLInputElement>("#th-range");
  range.max = String(end);
  range.value = String(ply);
  range.style.setProperty("--p", end ? `${(100 * ply) / end}%` : "0%");
  range.setAttribute("aria-valuetext", label);
  $("#th-ply").textContent = `${ply} / ${end}`;
  for (const [n, off] of [
    ["first", ply === 0],
    ["prev", ply === 0],
    ["next", ply === end],
    ["last", ply === end],
  ] as const)
    $<HTMLButtonElement>(`[data-th="${n}"]`).disabled = off;

  const extra: [string, string][] = [];
  if (frame.lost && tl.spec.kind === "go")
    extra.push(["被提子", `黑 ${frame.lost[0]} · 白 ${frame.lost[1]}`]);
  if (tl.spec.kind === "othello") {
    const count = (v: number) => frame.cells.filter((c) => c === v).length;
    extra.push(["盘面子数", `黑 ${count(1)} · 白 ${count(2)}`]);
  }
  if (frame.captured) extra.push(["已吃子", String(frame.captured.length)]);
  const [res, tone] = RESULT[rec.result] || [rec.result || "未知", "mute"];
  const first = rec.tengen_color !== "white";
  const rows: [string, string, boolean?][] = [
    ["天元执", sideName(game, first) + (first ? "（先手）" : "（后手）")],
    ["对手", opponentName(rec.opponent)],
    ["结果", `<span class="st st-${tone}">天元${esc(res)}</span>`, true],
    ["规则", ruleLabel(game, rec.rule)],
    ["轮到", ply === end && !tl.broken ? "终局" : sideName(game, ply % 2 === 0)],
    ...extra,
  ];
  $("#th-meta").innerHTML = rows
    .map(([k, v, raw]) => `<div><dt>${k}</dt><dd>${raw ? v : esc(v)}</dd></div>`)
    .join("");

  const list = $("#th-moves");
  list.querySelector(".on")?.classList.remove("on");
  const on = list.querySelector<HTMLElement>(`[data-ply="${ply}"]`);
  if (on) {
    on.classList.add("on");
    const top = on.offsetTop - list.offsetTop;
    if (top < list.scrollTop || top > list.scrollTop + list.clientHeight - 30)
      list.scrollTop = top - list.clientHeight / 2;
  } else list.scrollTop = 0;
}

export function openTheater(item: ReplayItem & { demo: boolean }) {
  if (!dlg) shell();
  const tl = buildTimeline(item.game, item.record);
  if (!tl) return;
  cur = { game: item.game, rec: item.record, tl, ply: 0, timer: 0, speed: 1 };
  $("#th-eyebrow").textContent = (item.demo ? "示例棋谱（非真实对局） · " : "") + (item.eyebrow || "");
  $("#th-title").textContent = item.title;
  $<HTMLInputElement>("#th-num").checked = tl.spec.kind === "gomoku";
  $("#th-num-wrap").hidden = tl.spec.kind === "xiangqi";
  $("#th-moves").innerHTML = tl.labels
    .map(
      (l, i) =>
        `<li class="${i % 2 ? "second" : "first"}"><button data-ply="${i + 1}"><i>${i + 1}</i>${esc(l)}</button></li>`,
    )
    .join("");
  const broken = $("#th-broken");
  broken.hidden = !tl.broken;
  broken.textContent = tl.broken
    ? `这条记录共 ${tl.total} 手，从第 ${tl.broken} 手起无法按规则还原，只显示前面能核对的部分。`
    : "";
  dlg.dataset.kind = tl.spec.kind;
  if (!dlg.open) dlg.showModal(); // 先显示再画，着法表才能量出滚动位置
  go(tl.frames.length - 1);
  paintPlay();
  $(".th-play").focus({ preventScroll: true });
}

export function closeTheater() {
  if (dlg?.open) dlg.close();
}
