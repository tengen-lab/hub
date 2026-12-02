const state = {
  overview: null,
  me: null,
  selectedRunId: null,
  selectedRunDetail: null,
  autoPoll: true,
  pollTimer: null,
  authTabMode: "login",
  replay: {
    gameKind: "go9",
    record: null,
    ply: 0,
  },
};

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtNum(n) {
  const num = Number(n ?? 0);
  if (num >= 1e9) return (num / 1e9).toFixed(2) + "B";
  if (num >= 1e6) return (num / 1e6).toFixed(2) + "M";
  if (num >= 1e3) return (num / 1e3).toFixed(1) + "K";
  return String(Math.round(num));
}

function statusBadge(status) {
  const map = {
    active: ["运行中", "green"],
    online: ["运行中", "green"],
    idle: ["空闲在线", "blue"],
    approved: ["已通过", "green"],
    pending: ["待审批", "amber"],
    paused: ["已暂停", "amber"],
    completed: ["已完成", "blue"],
    quarantined: ["已隔离", "red"],
    rejected: ["已拒绝", "red"],
    suspended: ["已停用", "red"],
    offline: ["离线", ""],
  };
  const [label, cls] = map[status] || [status || "-", ""];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

function switchTab(tabName) {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tabName));
  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tabName}`));
}

async function apiJson(url, opts = {}) {
  const res = await fetch(url, {
    credentials: "include",
    headers: { "content-type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { ok: res.ok, status: res.status, data };
}

function renderOverview() {
  const ov = state.overview;
  if (!ov) return;
  const s = ov.summary;
  document.getElementById("statNodes").textContent = `${s.online_nodes}/${s.total_nodes}`;
  document.getElementById("statSps").textContent = Number(s.live_sps ?? 0).toFixed(1);
  document.getElementById("statEvals").textContent = fmtNum(s.total_evals);
  document.getElementById("statGames").textContent = fmtNum(s.total_games);

  const modeMap = { approval: "管理员审批制", invite: "邀请码准入", open: "开放注册" };
  document.getElementById("modeBadge").textContent = `准入模式: ${modeMap[s.registration_mode] || s.registration_mode}`;

  const boardLink = document.getElementById("boardNavLink");
  if (s.board_url) {
    boardLink.href = s.board_url;
    boardLink.classList.remove("hidden");
  }

  // Runs grid
  const runsGrid = document.getElementById("runsGrid");
  if (!ov.runs.length) {
    runsGrid.innerHTML = `<div class="panel muted">暂无训练任务。管理员登录后可在「管理员后台」发布首个棋类训练任务。</div>`;
  } else {
    runsGrid.innerHTML = ov.runs.map((r) => {
      const pct = Math.min(100, Math.round((100 * Number(r.current_round || 0)) / Math.max(1, Number(r.target_rounds || 1))));
      const sel = state.selectedRunId === r.id ? "selected" : "";
      const elo = r.latest_elo !== null && r.latest_elo !== undefined ? Math.round(r.latest_elo) : "-";
      const loss = r.latest_loss !== null && r.latest_loss !== undefined ? Number(r.latest_loss).toFixed(3) : "-";
      return `
        <div class="run-card ${sel}" data-run-id="${esc(r.id)}">
          <div class="run-top">
            <div>
              <div class="run-title">${esc(r.title)}</div>
              <div class="muted mono">${esc(r.game)} · ${esc(r.arm)} · s${esc(r.seed)}</div>
            </div>
            ${statusBadge(r.status)}
          </div>
          <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
          <div class="muted mono">Round ${r.current_round} / ${r.target_rounds} (${pct}%) · 待吸收分片: ${r.pending_shards ?? 0}</div>
          <div class="metrics-row">
            <div class="metric-box"><div class="metric-label">总评估</div><div class="metric-val">${fmtNum(r.total_evals)}</div></div>
            <div class="metric-box"><div class="metric-label">最新 Loss</div><div class="metric-val">${loss}</div></div>
            <div class="metric-box"><div class="metric-label">最新 Elo</div><div class="metric-val">${elo}</div></div>
          </div>
        </div>
      `;
    }).join("");

    runsGrid.querySelectorAll(".run-card").forEach((el) => {
      el.addEventListener("click", () => selectRun(el.dataset.runId));
    });

    if (!state.selectedRunId && ov.runs.length) {
      selectRun(ov.runs[0].id);
    }
  }

  // Workers table
  const wt = document.getElementById("workersTbody");
  if (!ov.nodes.length) {
    wt.innerHTML = `<tr><td colspan="8" class="muted">暂无在线算力节点</td></tr>`;
  } else {
    wt.innerHTML = ov.nodes.map((n) => {
      let roles = [];
      try { roles = JSON.parse(n.roles_json || "[]"); } catch {}
      return `
        <tr>
          <td><strong>${esc(n.node_name)}</strong><div class="muted mono">${esc(n.id)}</div></td>
          <td>${esc(n.owner_name)}</td>
          <td class="mono">${esc(n.gpu_name || "CPU")}</td>
          <td class="mono">${esc(roles.join(", "))}</td>
          <td>${statusBadge(n.status)} ${n.current_role ? `<span class="badge blue">${esc(n.current_role)}</span>` : ""}</td>
          <td class="mono">${Number(n.last_sps || 0).toFixed(1)}/s</td>
          <td class="mono">${fmtNum(n.evals_contributed)} evals (${fmtNum(n.games_contributed)} 局)</td>
          <td class="muted mono">${esc((n.last_seen_at || "").replace("T", " ").slice(0, 19))}</td>
        </tr>
      `;
    }).join("");
  }

  // Leaderboard table
  const lb = document.getElementById("leaderboardTbody");
  if (!ov.leaderboard.length) {
    lb.innerHTML = `<tr><td colspan="8" class="muted">暂无贡献数据</td></tr>`;
  } else {
    lb.innerHTML = ov.leaderboard.map((u, idx) => `
      <tr>
        <td class="mono">${idx + 1}</td>
        <td><strong>${esc(u.display_name)}</strong></td>
        <td><span class="badge">${esc(u.role)}</span></td>
        <td class="mono">${u.active_nodes ?? 0}</td>
        <td class="mono">${fmtNum(u.evals_contributed)}</td>
        <td class="mono">${fmtNum(u.games_contributed)}</td>
        <td class="mono">${fmtNum(u.eval_matches_contributed)}</td>
        <td class="mono">${(Number(u.gpu_seconds || 0) / 3600).toFixed(2)}h</td>
      </tr>
    `).join("");
  }

  // Games chips
  document.getElementById("gamesCatalogList").innerHTML = (ov.games || []).map((g) => `
    <div class="chip">
      <strong>${esc(g.game_id)}</strong> · ${g.board_rows}×${g.board_cols}
      <div class="muted">${esc(g.external_protocol)} · ${esc(g.symmetry)}</div>
    </div>
  `).join("");
}

function buildLineChartSvg(points, xKey, yKey, color, emptyMsg) {
  if (!points.length) {
    return `<svg class="chart" viewBox="0 0 420 190"><text x="210" y="95" text-anchor="middle" fill="#8b9bb4" font-size="13">${esc(emptyMsg)}</text></svg>`;
  }
  const w = 420, h = 190, padL = 44, padR = 14, padT = 16, padB = 28;
  const xs = points.map((p) => Number(p[xKey] || 0));
  const ys = points.map((p) => Number(p[yKey] || 0));
  const minX = Math.min(...xs), maxX = Math.max(...xs) === minX ? minX + 1 : Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys) === minY ? minY + 1 : Math.max(...ys);

  const coords = points.map((p) => {
    const px = padL + ((Number(p[xKey] || 0) - minX) / (maxX - minX)) * (w - padL - padR);
    const py = h - padB - ((Number(p[yKey] || 0) - minY) / (maxY - minY)) * (h - padT - padB);
    return `${px.toFixed(1)},${py.toFixed(1)}`;
  });

  const last = points[points.length - 1];
  return `
    <svg class="chart" viewBox="0 0 ${w} ${h}">
      <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${h - padB}" stroke="#2a3446" />
      <line x1="${padL}" y1="${h - padB}" x2="${w - padR}" y2="${h - padB}" stroke="#2a3446" />
      <polyline fill="none" stroke="${color}" stroke-width="2.4" points="${coords.join(" ")}" />
      ${coords.map((c) => {
        const [cx, cy] = c.split(",");
        return `<circle cx="${cx}" cy="${cy}" r="3.2" fill="${color}" />`;
      }).join("")}
      <text x="${padL - 6}" y="${padT + 8}" text-anchor="end" fill="#8b9bb4" font-size="10">${maxY.toFixed(2)}</text>
      <text x="${padL - 6}" y="${h - padB}" text-anchor="end" fill="#8b9bb4" font-size="10">${minY.toFixed(2)}</text>
      <text x="${w - padR}" y="${h - 8}" text-anchor="end" fill="#8b9bb4" font-size="10">latest=${Number(last[yKey] || 0).toFixed(3)}</text>
    </svg>
  `;
}

async function selectRun(runId) {
  state.selectedRunId = runId;
  renderOverview();
  const res = await apiJson(`/api/v1/runs/${encodeURIComponent(runId)}`);
  if (!res.ok) return;
  state.selectedRunDetail = res.data;
  renderRunDetail();
}

function renderRunDetail() {
  const box = document.getElementById("runDetailBox");
  const d = state.selectedRunDetail;
  if (!d) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  const r = d.run;
  const doneEvals = (d.evals || []).filter((e) => e.status === "completed");

  const isAdmin = state.me?.user?.role === "admin";
  const adminBtns = isAdmin
    ? `<div class="inline-form">
         <button class="btn btn-sm" onclick="adminToggleRun('${esc(r.id)}', '${r.status === "active" ? "paused" : "active"}')">
           ${r.status === "active" ? "暂停训练" : "恢复训练"}
         </button>
       </div>`
    : "";

  box.innerHTML = `
    <div class="section-head">
      <div>
        <h3 style="margin:0">${esc(r.title)}</h3>
        <div class="muted mono">ID: ${esc(r.id)} · ${esc(r.game)} · ${esc(r.arm)} · Round ${r.current_round}/${r.target_rounds}</div>
      </div>
      ${adminBtns}
    </div>
    <div class="charts-grid">
      <div class="chart-box">
        <h4>训练 Loss 曲线（按 Round）</h4>
        ${buildLineChartSvg(d.metrics || [], "round", "loss_total", "#60a5fa", "等待首轮 Learner 完成")}
      </div>
      <div class="chart-box">
        <h4>里程碑胜率曲线（Win Rate vs 基准）</h4>
        ${buildLineChartSvg(doneEvals, "milestone", "win_rate", "#10b981", "等待首个 Evaluator 里程碑评测")}
      </div>
    </div>
    <h4>里程碑评测与对局回放</h4>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>Milestone</th><th>状态</th><th>胜率</th><th>Elo 估计</th><th>对局数</th><th>评测节点</th><th>样局回放</th></tr>
        </thead>
        <tbody>
          ${(d.evals || []).length ? d.evals.map((e, eIdx) => {
            let samples = [];
            try { samples = JSON.parse(e.sample_games_json || "[]"); } catch {}
            const replayBtns = samples.map((g, gIdx) =>
              `<button class="btn btn-sm btn-secondary" onclick="openReplay(${eIdx}, ${gIdx})">${esc(g.result)} (${g.moves.length}手)</button>`
            ).join(" ");
            return `
              <tr>
                <td class="mono">m${e.milestone}</td>
                <td>${statusBadge(e.status)}</td>
                <td class="mono">${e.win_rate !== null && e.win_rate !== undefined ? (100 * Number(e.win_rate)).toFixed(1) + "%" : "-"}</td>
                <td class="mono">${e.elo_estimate !== null && e.elo_estimate !== undefined ? Math.round(e.elo_estimate) : "-"}</td>
                <td class="mono">${e.games_played || 0}</td>
                <td>${esc(e.evaluator_owner || "-")}</td>
                <td>${replayBtns || '<span class="muted">-</span>'}</td>
              </tr>
            `;
          }).join("") : `<tr><td colspan="7" class="muted">尚无里程碑检查点</td></tr>`}
        </tbody>
      </table>
    </div>
  `;
}

window.adminToggleRun = async function (runId, nextStatus) {
  await apiJson(`/api/v1/admin/runs/${encodeURIComponent(runId)}`, {
    method: "PATCH",
    body: JSON.stringify({ status: nextStatus }),
  });
  await refreshAll();
};

window.openReplay = function (evalIdx, gameIdx) {
  const e = state.selectedRunDetail?.evals?.[evalIdx];
  if (!e) return;
  const samples = JSON.parse(e.sample_games_json || "[]");
  const rec = samples[gameIdx];
  if (!rec) return;
  state.replay = {
    gameKind: state.selectedRunDetail.run.game,
    record: rec,
    ply: rec.moves.length,
  };
  document.getElementById("replayTitle").textContent = `${rec.opponent} · ${rec.result.toUpperCase()}`;
  document.getElementById("replayMeta").textContent = `Tengen 执${rec.tengen_color} · 共 ${rec.moves.length} 手 · 规则 ${rec.rule}`;
  document.getElementById("replayModal").classList.remove("hidden");
  renderReplayBoard();
};

function renderXiangqiBoard(wrap, record, ply) {
  const files = 9, ranks = 10, cell = 38, pad = 26;
  const w = (files - 1) * cell + 2 * pad;
  const h = (ranks - 1) * cell + 2 * pad;
  const board = [
    ["車","馬","象","士","將","士","象","馬","車"],
    new Array(9).fill(null),
    [null,"砲",null,null,null,null,null,"砲",null],
    ["卒",null,"卒",null,"卒",null,"卒",null,"卒"],
    new Array(9).fill(null),
    new Array(9).fill(null),
    ["兵",null,"兵",null,"兵",null,"兵",null,"兵"],
    [null,"炮",null,null,null,null,null,"炮",null],
    new Array(9).fill(null),
    ["俥","傌","相","仕","帥","仕","相","傌","俥"],
  ].map((row, r) => row.map((label) => label ? { label, red: r >= 5 } : null));

  let lastDest = null;
  const seq = record.moves_uci || [];
  for (let i = 0; i < Math.min(ply, seq.length); i++) {
    const mv = seq[i];
    if (typeof mv !== "string" || mv.length !== 4) continue;
    const fc = mv.charCodeAt(0) - 97, fr = 9 - Number(mv[1]);
    const tc = mv.charCodeAt(2) - 97, tr = 9 - Number(mv[3]);
    if (fr >= 0 && fr < 10 && tr >= 0 && tr < 10 && fc >= 0 && fc < 9 && tc >= 0 && tc < 9) {
      board[tr][tc] = board[fr][fc];
      board[fr][fc] = null;
      if (i === ply - 1) lastDest = [tr, tc];
    }
  }

  const lines = [];
  for (let r = 0; r < ranks; r++) {
    const y = pad + r * cell;
    lines.push(`<line x1="${pad}" y1="${y}" x2="${w - pad}" y2="${y}" stroke="#7c5c36" stroke-width="1"/>`);
  }
  for (let c = 0; c < files; c++) {
    const x = pad + c * cell;
    if (c === 0 || c === files - 1) {
      lines.push(`<line x1="${x}" y1="${pad}" x2="${x}" y2="${h - pad}" stroke="#7c5c36" stroke-width="1"/>`);
    } else {
      lines.push(`<line x1="${x}" y1="${pad}" x2="${x}" y2="${pad + 4 * cell}" stroke="#7c5c36" stroke-width="1"/>`);
      lines.push(`<line x1="${x}" y1="${pad + 5 * cell}" x2="${x}" y2="${h - pad}" stroke="#7c5c36" stroke-width="1"/>`);
    }
  }
  // Palaces & river label
  lines.push(`<line x1="${pad + 3 * cell}" y1="${pad}" x2="${pad + 5 * cell}" y2="${pad + 2 * cell}" stroke="#7c5c36"/>`);
  lines.push(`<line x1="${pad + 5 * cell}" y1="${pad}" x2="${pad + 3 * cell}" y2="${pad + 2 * cell}" stroke="#7c5c36"/>`);
  lines.push(`<line x1="${pad + 3 * cell}" y1="${pad + 7 * cell}" x2="${pad + 5 * cell}" y2="${pad + 9 * cell}" stroke="#7c5c36"/>`);
  lines.push(`<line x1="${pad + 5 * cell}" y1="${pad + 7 * cell}" x2="${pad + 3 * cell}" y2="${pad + 9 * cell}" stroke="#7c5c36"/>`);
  lines.push(`<text x="${w / 2}" y="${pad + 4.5 * cell + 5}" text-anchor="middle" fill="#6b4f2d" font-size="14">楚 河        漢 界</text>`);

  const pieces = [];
  for (let r = 0; r < ranks; r++) {
    for (let c = 0; c < files; c++) {
      const pc = board[r][c];
      if (!pc) continue;
      const cx = pad + c * cell, cy = pad + r * cell;
      const isLast = lastDest && lastDest[0] === r && lastDest[1] === c;
      pieces.push(`<circle cx="${cx}" cy="${cy}" r="${cell * 0.43}" fill="#f7e4be" stroke="${isLast ? "#2563eb" : "#5c4023"}" stroke-width="${isLast ? 2.4 : 1.2}"/>`);
      pieces.push(`<text x="${cx}" y="${cy + 5}" text-anchor="middle" font-size="15" font-weight="700" fill="${pc.red ? "#b91c1c" : "#111827"}">${pc.label}</text>`);
    }
  }

  wrap.innerHTML = `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="background:#e5c38e;border-radius:8px;">${lines.join("")}${pieces.join("")}</svg>`;
}

function renderReplayBoard() {
  const { gameKind, record, ply } = state.replay;
  const wrap = document.getElementById("replayBoardWrap");
  document.getElementById("replayPlyLabel").textContent = `${ply} / ${record.moves.length}`;
  if (gameKind === "xiangqi") {
    renderXiangqiBoard(wrap, record, ply);
    return;
  }
  const isGomoku = gameKind.startsWith("gomoku");
  const isGo = gameKind.startsWith("go");
  const size = isGomoku ? 15 : isGo ? 9 : gameKind === "othello8" ? 8 : 4;
  const cell = isGomoku ? 22 : 34;
  const pad = 22;
  const span = (size - 1) * cell + 2 * pad;

  const gridLines = [];
  for (let i = 0; i < size; i++) {
    const pos = pad + i * cell;
    gridLines.push(`<line x1="${pad}" y1="${pos}" x2="${span - pad}" y2="${pos}" stroke="#92754b" stroke-width="1"/>`);
    gridLines.push(`<line x1="${pos}" y1="${pad}" x2="${pos}" y2="${span - pad}" stroke="#92754b" stroke-width="1"/>`);
  }

  const stones = new Map();
  for (let i = 0; i < ply; i++) {
    const act = record.moves[i];
    if (act >= size * size) continue;
    stones.set(act, { color: i % 2 === 0 ? "#111827" : "#f8fafc", num: i + 1, isLast: i === ply - 1 });
  }

  const stoneEls = [];
  stones.forEach((st, idx) => {
    const r = Math.floor(idx / size);
    const c = idx % size;
    const cx = pad + c * cell;
    const cy = pad + r * cell;
    stoneEls.push(`<circle cx="${cx}" cy="${cy}" r="${cell * 0.42}" fill="${st.color}" stroke="${st.isLast ? "#ef4444" : "#374151"}" stroke-width="${st.isLast ? 2 : 1}" />`);
    stoneEls.push(`<text x="${cx}" y="${cy + 3.5}" text-anchor="middle" font-size="9" fill="${st.color === "#111827" ? "#e5e7eb" : "#111827"}">${st.num}</text>`);
  });

  wrap.innerHTML = `
    <svg width="${span}" height="${span}" viewBox="0 0 ${span} ${span}" style="background:#dcb47a;border-radius:8px;">
      ${gridLines.join("")}
      ${stoneEls.join("")}
    </svg>
  `;
}

function renderAccountPanel() {
  const box = document.getElementById("accountBox");
  const authBtn = document.getElementById("authActionBtn");
  const adminTabBtn = document.getElementById("adminTabBtn");
  const regMode = state.overview?.summary?.registration_mode || "approval";

  if (!state.me) {
    authBtn.textContent = "注册 / 登录";
    adminTabBtn.classList.add("hidden");
    box.innerHTML = `
      <h3>账号登录与注册</h3>
      <div class="inline-form" style="margin-bottom:12px">
        <button class="btn ${state.authTabMode === "login" ? "btn-primary" : ""}" onclick="setAuthMode('login')">已有账号登录</button>
        <button class="btn ${state.authTabMode === "signup" ? "btn-primary" : ""}" onclick="setAuthMode('signup')">注册新账号</button>
      </div>
      ${state.authTabMode === "signup" ? `
        <div class="form-grid">
          <label>昵称 <input id="authName" type="text" placeholder="你的代号" /></label>
          <label>邮箱 <input id="authEmail" type="email" placeholder="you@example.com" /></label>
          <label>密码（≥8位） <input id="authPass" type="password" /></label>
          ${regMode === "invite" ? `<label>邀请码（必填） <input id="authInvite" type="text" placeholder="TG-XXXXXXXX" /></label>` : ""}
        </div>
        <div class="form-actions">
          <button class="btn btn-primary" onclick="submitSignup()">提交注册</button>
          <span id="authMsg" class="msg"></span>
        </div>
      ` : `
        <div class="form-grid">
          <label>邮箱 <input id="authEmail" type="email" placeholder="you@example.com" /></label>
          <label>密码 <input id="authPass" type="password" /></label>
        </div>
        <div class="form-actions">
          <button class="btn btn-primary" onclick="submitLogin()">登录</button>
          <span id="authMsg" class="msg"></span>
        </div>
      `}
    `;
    return;
  }

  const u = state.me.user;
  authBtn.textContent = `${u.name} (${u.role === "admin" ? "管理员" : "贡献者"})`;
  adminTabBtn.classList.toggle("hidden", u.role !== "admin");

  const inviteRedeemHtml = u.approval_status !== "approved"
    ? `<div class="accent-panel panel" style="margin-top:10px">
         <div>你的账号当前状态：${statusBadge(u.approval_status)}</div>
         <div class="muted" style="margin-top:4px">等待管理员批准，或直接输入邀请码自助激活：</div>
         <div class="inline-form">
           <input id="redeemInviteInput" type="text" placeholder="输入邀请码 TG-..." />
           <button class="btn btn-primary btn-sm" onclick="submitRedeemInvite()">立即激活</button>
         </div>
         <div id="redeemMsg" class="msg"></div>
       </div>`
    : "";

  const keysHtml = (state.me.keys || []).map((k) => `
    <div class="mini-item">
      <span class="mono">${esc(k.name || "key")} (${esc(k.start || "tengen_")}...)</span>
      <button class="btn btn-sm" onclick="revokeWorkerKey('${esc(k.id)}')">撤销</button>
    </div>
  `).join("");

  box.innerHTML = `
    <div class="section-head" style="margin-bottom:8px">
      <h3 style="margin:0">我的账号与凭证</h3>
      <button class="btn btn-sm" onclick="submitLogout()">退出登录</button>
    </div>
    <div><strong>${esc(u.name)}</strong> <span class="muted mono">&lt;${esc(u.email)}&gt;</span></div>
    <div style="margin:8px 0">
      状态：${statusBadge(u.approval_status)}
      <span class="badge blue">允许角色: ${esc((u.allowed_roles || []).join(", ") || "无")}</span>
    </div>
    ${inviteRedeemHtml}
    <div class="inline-form" style="margin-top:12px">
      <input id="newKeyName" type="text" placeholder="新 Key 名称（如 Colab-L4）" />
      <button class="btn btn-secondary btn-sm" onclick="createNewWorkerKey()" ${u.approval_status !== "approved" ? "disabled" : ""}>生成 API Key</button>
    </div>
    <div id="createdKeyBox" class="msg"></div>
    <div class="mini-list">${keysHtml || '<div class="muted">暂无 API Key，推荐使用 `tengen login` 设备授权</div>'}</div>
  `;
}

window.setAuthMode = (m) => { state.authTabMode = m; renderAccountPanel(); };

window.submitSignup = async () => {
  const name = document.getElementById("authName").value.trim();
  const email = document.getElementById("authEmail").value.trim();
  const password = document.getElementById("authPass").value;
  const invite = document.getElementById("authInvite")?.value?.trim();
  const headers = invite ? { "x-tengen-invite-code": invite } : {};
  const res = await apiJson("/api/auth/sign-up/email", {
    method: "POST",
    headers,
    body: JSON.stringify({ name, email, password }),
  });
  const msg = document.getElementById("authMsg");
  if (!res.ok) {
    msg.textContent = res.data?.message || `注册失败 (${res.status})`;
    return;
  }
  await apiJson("/api/auth/sign-in/email", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  await refreshAll();
};

window.submitLogin = async () => {
  const email = document.getElementById("authEmail").value.trim();
  const password = document.getElementById("authPass").value;
  const res = await apiJson("/api/auth/sign-in/email", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    document.getElementById("authMsg").textContent = res.data?.message || `登录失败 (${res.status})`;
    return;
  }
  await refreshAll();
};

window.submitLogout = async () => {
  await apiJson("/api/auth/sign-out", { method: "POST", body: JSON.stringify({}) });
  state.me = null;
  await refreshAll();
};

window.submitRedeemInvite = async () => {
  const code = document.getElementById("redeemInviteInput").value.trim();
  const res = await apiJson("/api/v1/account/redeem-invite", {
    method: "POST",
    body: JSON.stringify({ code }),
  });
  document.getElementById("redeemMsg").textContent = res.ok ? "激活成功！" : (res.data?.error || "激活失败");
  await refreshAll();
};

window.createNewWorkerKey = async () => {
  const name = document.getElementById("newKeyName").value.trim() || "Worker CLI";
  const res = await apiJson("/api/v1/account/keys", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  if (res.ok) {
    document.getElementById("createdKeyBox").innerHTML = `<strong>仅显示一次，请妥善保存：</strong><code class="mono">${esc(res.data.key)}</code>`;
    await refreshMe();
  }
};

window.revokeWorkerKey = async (id) => {
  await apiJson(`/api/v1/account/keys/${encodeURIComponent(id)}`, { method: "DELETE" });
  await refreshMe();
};

async function refreshAdmin() {
  if (state.me?.user?.role !== "admin") return;
  const res = await apiJson("/api/v1/admin/state");
  if (!res.ok) return;
  const d = res.data;
  document.getElementById("adminRegModeSelect").value = d.settings.registration_mode;

  document.getElementById("inviteListBox").innerHTML = (d.invites || []).map((inv) => `
    <div class="mini-item">
      <span class="mono"><strong>${esc(inv.code)}</strong> (${inv.used_count}/${inv.max_uses}) ${inv.grants_learn ? "· 可训Learner" : ""}</span>
      <span class="muted">${esc(inv.note || "")}</span>
    </div>
  `).join("");

  document.getElementById("adminUsersTbody").innerHTML = (d.users || []).map((u) => `
    <tr>
      <td><strong>${esc(u.display_name)}</strong></td>
      <td class="mono">${esc(u.email)}</td>
      <td>${statusBadge(u.approval_status)} <span class="badge">${esc(u.role)}</span></td>
      <td>${u.can_learn ? '<span class="badge green">允许 Learner</span>' : '<span class="badge">仅 Actor/Eval</span>'}</td>
      <td class="mono">${fmtNum(u.evals_contributed)} evals</td>
      <td class="inline-form">
        <button class="btn btn-sm btn-primary" onclick="adminApprove('${esc(u.id)}', 'approved', ${u.can_learn ? "true" : "false"})">批准</button>
        <button class="btn btn-sm" onclick="adminApprove('${esc(u.id)}', 'approved', ${u.can_learn ? "false" : "true"})">${u.can_learn ? "收回Learner" : "授予Learner"}</button>
        <button class="btn btn-sm" onclick="adminApprove('${esc(u.id)}', 'suspended', false)">停用</button>
      </td>
    </tr>
  `).join("");
}

window.adminApprove = async (userId, approvalStatus, canLearn) => {
  await apiJson(`/api/v1/admin/users/${encodeURIComponent(userId)}/approve`, {
    method: "POST",
    body: JSON.stringify({ approval_status: approvalStatus, can_learn: canLearn }),
  });
  await refreshAdmin();
};

async function refreshMe() {
  const meRes = await apiJson("/api/v1/me");
  state.me = meRes.ok ? meRes.data : null;
  renderAccountPanel();
}

async function refreshAll() {
  const ovRes = await apiJson("/api/v1/dashboard/overview");
  if (ovRes.ok) {
    state.overview = ovRes.data;
    renderOverview();
  }
  await refreshMe();
  if (state.selectedRunId) {
    const det = await apiJson(`/api/v1/runs/${encodeURIComponent(state.selectedRunId)}`);
    if (det.ok) {
      state.selectedRunDetail = det.data;
      renderRunDetail();
    }
  }
  await refreshAdmin();
}

function setupEvents() {
  document.getElementById("originEcho1").textContent = location.origin;

  document.querySelectorAll(".tab").forEach((b) => {
    b.addEventListener("click", () => switchTab(b.dataset.tab));
  });
  document.getElementById("authActionBtn").addEventListener("click", () => switchTab("connect"));
  document.getElementById("toggleAutoPoll").addEventListener("click", (ev) => {
    state.autoPoll = !state.autoPoll;
    ev.target.textContent = `自动刷新: ${state.autoPoll ? "开" : "关"}`;
  });

  document.getElementById("saveRegModeBtn").addEventListener("click", async () => {
    const mode = document.getElementById("adminRegModeSelect").value;
    await apiJson("/api/v1/admin/settings", {
      method: "PATCH",
      body: JSON.stringify({ registration_mode: mode }),
    });
    await refreshAll();
  });

  document.getElementById("createInviteBtn").addEventListener("click", async () => {
    const note = document.getElementById("inviteNoteInput").value.trim();
    const max_uses = Number(document.getElementById("inviteMaxUsesInput").value || 5);
    const grants_learn = document.getElementById("inviteGrantsLearn").checked;
    await apiJson("/api/v1/admin/invites", {
      method: "POST",
      body: JSON.stringify({ note, max_uses, grants_learn }),
    });
    await refreshAdmin();
  });

  document.getElementById("createRunBtn").addEventListener("click", async () => {
    const body = {
      title: document.getElementById("newRunTitle").value.trim(),
      game: document.getElementById("newRunGame").value,
      arm: document.getElementById("newRunArm").value.trim(),
      target_rounds: Number(document.getElementById("newRunRounds").value || 64),
      evals_per_round: Number(document.getElementById("newRunEvalsRound").value || 32768),
      evals_per_shard: Number(document.getElementById("newRunEvalsShard").value || 16384),
      shards_per_round: Number(document.getElementById("newRunShardsRound").value || 2),
      milestone_interval: Number(document.getElementById("newRunMsInterval").value || 8),
    };
    const res = await apiJson("/api/v1/admin/runs", { method: "POST", body: JSON.stringify(body) });
    document.getElementById("createRunMsg").textContent = res.ok ? `已创建 ${res.data.run.id}` : (res.data?.error || "创建失败");
    if (res.ok) {
      state.selectedRunId = res.data.run.id;
      await refreshAll();
    }
  });

  document.getElementById("approveDeviceBtn").addEventListener("click", async () => {
    const userCode = document.getElementById("deviceUserCodeInput").value.trim();
    const msg = document.getElementById("deviceApproveMsg");
    if (!state.me) {
      msg.textContent = "请先在下方登录并完成账号审批后再授权终端。";
      return;
    }
    const claim = await apiJson(`/api/auth/device?user_code=${encodeURIComponent(userCode)}`, { method: "GET" });
    if (!claim.ok) {
      msg.textContent = claim.data?.error_description || claim.data?.message || `认领设备码失败 (${claim.status})`;
      return;
    }
    const res = await apiJson("/api/auth/device/approve", {
      method: "POST",
      body: JSON.stringify({ userCode }),
    });
    msg.textContent = res.ok ? "客户端授权成功！可以切回终端继续运行。" : (res.data?.message || `授权失败 (${res.status})`);
  });

  // Replay modal controls
  document.getElementById("closeReplayBtn").addEventListener("click", () => {
    document.getElementById("replayModal").classList.add("hidden");
  });
  document.getElementById("replayFirst").addEventListener("click", () => { state.replay.ply = 0; renderReplayBoard(); });
  document.getElementById("replayPrev").addEventListener("click", () => { state.replay.ply = Math.max(0, state.replay.ply - 1); renderReplayBoard(); });
  document.getElementById("replayNext").addEventListener("click", () => { state.replay.ply = Math.min(state.replay.record.moves.length, state.replay.ply + 1); renderReplayBoard(); });
  document.getElementById("replayLast").addEventListener("click", () => { state.replay.ply = state.replay.record.moves.length; renderReplayBoard(); });

  const params = new URLSearchParams(location.search);
  const uc = params.get("user_code");
  if (location.pathname === "/connect" || uc) {
    switchTab("connect");
    document.getElementById("deviceApproveCard").classList.remove("hidden");
    if (uc) document.getElementById("deviceUserCodeInput").value = uc;
  } else if (location.pathname === "/login") {
    switchTab("connect");
  }
}

setupEvents();
refreshAll();
state.pollTimer = setInterval(() => {
  if (state.autoPoll) refreshAll();
}, 5000);
