// 棋谱库：汇集各训练线里程碑评测留下的样局。
import { boardSvg, buildTimeline, gameSpec, ruleLabel, sideName } from "../boards";
import { opponentName } from "../theater";
import type { Ctx, RunDetail, SampleGame, View } from "../types";
import { api, esc, parseJson, setHtml, stamp, status } from "../util";
import { demoChip } from "./home";

let filter = "all";
interface Item {
  game: string;
  title: string;
  run: string;
  milestone: number;
  at: string;
  record: SampleGame;
  i: number;
}
let cache: { sig: string; items: Item[] | null } = { sig: "", items: null };

async function load(ctx: Ctx) {
  const runs = (ctx.overview?.runs ?? []).filter((r) => r.ratings.some((e) => e.status === "completed"));
  // 评测没有新增就不重复拉取档案
  const sig = `${ctx.demo}|${runs.map((r) => `${r.id}:${r.ratings.filter((e) => e.status === "completed").length}`).join(",")}`;
  if (sig === cache.sig) return;
  cache = { sig, items: null };
  const details = ctx.demo
    ? runs.map((r) => ctx.demoDetail(r.id))
    : (
        await Promise.all(runs.map((r) => api<RunDetail>(`/api/v1/runs/${encodeURIComponent(r.id)}`)))
      ).flatMap((x) => (x.data && x.ok ? [x.data] : []));
  const items: Item[] = [];
  for (const d of details) {
    for (const e of d.evals) {
      if (e.status !== "completed") continue;
      parseJson<SampleGame[]>(e.sample_games_json, []).forEach((record, i) =>
        items.push({
          game: d.run.game,
          title: d.run.title,
          run: d.run.id,
          milestone: e.milestone,
          at: e.completed_at ?? "",
          record,
          i,
        }),
      );
    }
  }
  items.sort((a, b) => (a.at < b.at ? 1 : -1));
  if (cache.sig === sig) cache.items = items;
}

function card(it: Item, index: number, demo: boolean) {
  const tl = buildTimeline(it.game, it.record);
  if (!tl) return "";
  const first = it.record.tengen_color !== "white";
  return (
    `<li class="kifu"><button data-action="open" data-index="${index}" aria-label="回放：${esc(it.title)}">${boardSvg(tl.spec, tl.frames.at(-1)!, { coords: false, label: `${tl.spec.name}终局局面` })}</button>` +
    `<div><h3>${esc(it.title)}${demo ? demoChip : ""}</h3><p class="num">第 ${it.milestone} 轮 · 第 ${it.i + 1} 局 · ${tl.labels.length} 手</p><p>天元执${sideName(it.game, first)}，对 ${esc(opponentName(it.record.opponent))}</p><p>${esc(ruleLabel(it.game, it.record.rule))}</p><p>${status(
      it.record.result === "win" ? "approved" : it.record.result === "loss" ? "failed" : "archived",
      it.record.result === "win" ? "天元胜" : it.record.result === "loss" ? "天元负" : "和棋",
    )} ${stamp(it.at)}</p></div></li>`
  );
}

export const games: View = {
  title: "棋谱",
  mount(root) {
    root.innerHTML =
      '<div class="page-head"><h1>棋谱库</h1><p>每次里程碑评测会留下几盘样局。胜率只说明谁赢得多，它怎么下的要看棋。</p></div><div id="g-filter" class="controls"></div><div id="g-list"></div>';
  },
  async update(root, ctx) {
    if (!ctx.overview) return;
    if (!cache.items) setHtml(root.querySelector("#g-list"), '<p class="quiet loading">正在收集棋谱…</p>');
    await load(ctx);
    if (!root.isConnected || !cache.items) return;
    const kinds = [...new Set(cache.items.flatMap((i) => gameSpec(i.game)?.kind ?? []))] as string[];
    if (!kinds.includes(filter)) filter = "all";
    const NAMES: Record<string, string> = {
      go: "围棋",
      gomoku: "五子棋",
      xiangqi: "象棋",
      othello: "黑白棋",
    };
    setHtml(
      root.querySelector("#g-filter"),
      kinds.length > 1
        ? `<div class="seg" role="group" aria-label="棋种"><span>棋种</span>${["all", ...kinds].map((k) => `<button data-action="filter" data-value="${k}" aria-pressed="${k === filter}">${NAMES[k] || "全部"}</button>`).join("")}</div>`
        : "",
    );
    const list = cache.items
      .map((it, i): [Item, number] => [it, i])
      .filter(([it]) => filter === "all" || gameSpec(it.game)?.kind === filter)
      .slice(0, 60);
    setHtml(
      root.querySelector("#g-list"),
      list.length
        ? `<ul class="kifus">${list.map(([it, i]) => card(it, i, ctx.demo)).join("")}</ul>`
        : `<div class="empty"><h3>还没有棋谱</h3><p>里程碑评测完成后，样局会自动出现在这里。</p>${ctx.demo ? "" : '<p class="btn-row"><button class="btn primary" data-action="demo-on">打开示例实况预览</button></p>'}</div>`,
    );
  },
  action(name, el, ctx) {
    if (name === "filter") {
      filter = el.dataset.value ?? "all";
      void this.update(ctx.root, ctx);
      return true;
    }
    if (name === "open") {
      const it = cache.items?.[Number(el.dataset.index)];
      if (!it) return true;
      ctx.replay({
        game: it.game,
        record: it.record,
        eyebrow: `第 ${it.milestone} 轮里程碑评测`,
        title: it.title,
      });
      return true;
    }
    return false;
  },
};
