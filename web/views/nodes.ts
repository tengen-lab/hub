// 算力：分工、节点、贡献榜。
import { ago, cnText, esc, hours, int, parseJson, ROLE, section, setHtml, status } from "../util";

import type { Overview, View, WorkerRole } from "../types";

const JOB: Record<WorkerRole, [string, string]> = {
  actor: ["对弈", "拿当前权重自己和自己下棋，交回棋谱分片"],
  learner: ["学习", "吸收棋谱，更新并发布权重；每条线同时只有一个"],
  evaluator: ["评测", "拿里程碑权重和固定对手对局，量出强弱"],
};

function jobs(ov: Overview) {
  return `<ol class="jobs">${(["actor", "learner", "evaluator"] as const)
    .map((r) => {
      const on = ov.nodes.filter((n) => n.status === "online" && n.current_role === r);
      return `<li class="role-${r}"><h3><i></i>${JOB[r][0]}<b class="num">${on.length}</b></h3><p>${JOB[r][1]}</p><p class="num quiet">${on.length ? on.map((n) => esc(n.node_name)).join("、") : "当前没有节点"}</p></li>`;
    })
    .join("")}</ol>`;
}

function table(ov: Overview) {
  if (!ov.nodes.length)
    return '<div class="empty"><h3>还没有节点接入</h3><p>有显卡的机器都可以来下棋。</p><p class="btn-row"><a class="btn primary" href="/connect" data-link>接入一台机器</a></p></div>';
  const titles = new Map(ov.runs.map((r) => [r.id, r.title]));
  return `<div class="scroll"><table class="ledger"><thead><tr><th>节点</th><th>归属</th><th>硬件</th><th>可做</th><th>现在</th><th class="r">速度（次/秒）</th><th class="r">累计评估</th><th class="r">累计棋局</th><th>最近心跳</th></tr></thead><tbody>${ov.nodes
    .map(
      (n) =>
        `<tr class="${n.status === "offline" ? "dim" : ""}"><td><b>${esc(n.node_name)}</b></td><td>${esc(n.owner_name)}</td><td class="num">${esc(n.gpu_name || "CPU")}</td><td>${parseJson<
          WorkerRole[]
        >(n.roles_json, [])
          .map((r) => esc(ROLE[r] || r))
          .join(
            "、",
          )}</td><td>${status(n.status)}${n.current_role && n.status === "online" ? ` ${esc(ROLE[n.current_role] || n.current_role)}${n.current_run_id && titles.has(n.current_run_id) ? ` <a href="/runs/${encodeURIComponent(n.current_run_id)}" data-link>${esc(titles.get(n.current_run_id))}</a>` : ""}` : ""}</td><td class="num r">${n.last_sps && n.status !== "offline" ? int(n.last_sps) : "—"}</td><td class="num r">${cnText(n.evals_contributed)}</td><td class="num r">${cnText(n.games_contributed)}</td><td>${ago(n.last_seen_at)}</td></tr>`,
    )
    .join("")}</tbody></table></div>`;
}

function board(ov: Overview) {
  const list = ov.leaderboard.filter(
    (u) => u.evals_contributed || u.eval_matches_contributed || u.gpu_seconds,
  );
  if (!list.length) return '<p class="quiet">还没有贡献记录。完成第一个任务后，名字会立刻出现在这里。</p>';
  const max = Math.max(...list.map((u) => u.evals_contributed), 1);
  return `<div class="scroll"><table class="ledger rank"><thead><tr><th></th><th>贡献者</th><th>自对弈评估</th><th class="r">棋局</th><th class="r">评测对局</th><th class="r">GPU 小时</th><th class="r">在线节点</th></tr></thead><tbody>${list
    .map(
      (u, i) =>
        `<tr><td class="num rank-n">${i + 1}</td><td><b>${esc(u.display_name)}</b>${u.role === "admin" ? ' <span class="quiet">管理员</span>' : ""}</td><td class="rank-bar"><span class="num">${cnText(u.evals_contributed)}</span><i style="width:${((100 * u.evals_contributed) / max).toFixed(1)}%"></i></td><td class="num r">${cnText(u.games_contributed)}</td><td class="num r">${int(u.eval_matches_contributed)}</td><td class="num r">${hours(u.gpu_seconds)}</td><td class="num r">${u.active_nodes ?? 0}</td></tr>`,
    )
    .join("")}</tbody></table></div>`;
}

export const nodes: View = {
  title: "算力",
  mount(root) {
    root.innerHTML = `<div class="page-head"><h1>算力</h1><p>三种活分给不同的机器做：对弈的出棋谱，学习的改网络，评测的量强弱。</p></div>${section(
      "jobs",
      "分工",
      "",
      '<div id="n-jobs"></div>',
    )}${section(
      "node-list",
      "节点",
      "",
      '<div id="n-table"></div>',
    )}${section("rank", "贡献榜", "按自对弈评估次数排序，只统计已经交回结果的任务。", '<div id="n-board"></div>')}`;
  },
  update(root, ctx) {
    if (!ctx.overview) return;
    setHtml(root.querySelector("#n-jobs"), jobs(ctx.overview));
    setHtml(root.querySelector("#n-table"), table(ctx.overview));
    setHtml(root.querySelector("#n-board"), board(ctx.overview));
  },
};
