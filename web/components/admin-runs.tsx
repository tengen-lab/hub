// 管理页的训练线：状态、派任务的优先级、热改参数和覆盖项、发公告、导出数据，以及新建。
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { NOTICE_KINDS } from "../../src/domain";
import { GAME_CATALOG } from "../../src/games";
import { adminQuery, api } from "../api";
import { gameSpec } from "../boards";
import { NOTICE, parseJson, roundText } from "../format";
import { usePoll } from "../hooks";
import type { AdminRun } from "../types";
import { ActionButton, Field, Form, numeric, PagePending, Section, Status, Table } from "../ui";

const patchRun = (id: string, body: Record<string, unknown>) =>
  api(`/api/v1/admin/runs/${encodeURIComponent(id)}`, { method: "PATCH", body });

/** 可以热改的参数：字段、名称、悬停说明、最小值。 */
const PARAMS = [
  ["priority", "优先级", "派任务时数值大的先派", undefined],
  ["milestone_interval", "评测间隔", "每隔多少轮存一份里程碑权重并安排评测", 1],
  ["samples_per_round", "每轮样本数", "每轮最多学多少条根样本，至少 512；改了下一轮会存续训存档", 512],
  ["reuse", "复用次数", "每个通过校验的新根局面可学几条；改了下一轮会存续训存档", 1],
  ["target_rounds", "目标轮数", "训到第几轮停，0 表示一直训", 0],
  ["max_model_lag_rounds", "最大落后轮数", "棋谱所用权重最多允许落后几轮；改了下一轮会存续训存档", 0],
] as const;

/** 服务器认得的覆盖项（src/admin.ts），其余的会被拒绝。 */
const OVERRIDE_NUMBERS = [
  "eval_mcts_evals",
  "eval_pairs",
  "n_parallel_sp",
  "n_evals_full",
  "n_evals_fast",
  "max_considered_actions",
  "root_buf_cap",
  "lr_decay_rounds",
  "swa_scale",
];
const OVERRIDE_WORDS = ["compile_eval", "compile_train", "grad_checkpoint", "publish_swa_actor"];
const OVERRIDE_TIPS: Record<string, string> = {
  eval_mcts_evals: "里程碑评测（含复核）时天元每步的评估次数；手上的评测复核完再改",
  n_evals_fast: "自对弈快步每手评估次数，默认 1（微搜脱盲可设 4～8）；需最低客户端版本 ≥ 22",
  max_considered_actions: "自对弈 Gumbel 根候选上限（至少 2，默认 16；M=97 建议 8）；需最低客户端版本 ≥ 22",
  root_buf_cap: "0，或至少 16",
  swa_scale: "SWA 平滑窗口，0 关闭；需最低客户端版本 ≥ 15",
  publish_swa_actor: "on / off：是否发布 SWA 权重给自弈和评测；设 on 前需先设 swa_scale ≥ 1，且最低客户端版本 ≥ 15",
};

function StatusActions({ r }: { r: AdminRun }) {
  return (
    <span className="btns adm-run-act">
      {r.import_pending === 1 && <span className="quiet">等待导入文件</span>}
      {r.restore_blocked === 1 && <span className="quiet">文件已清理，无法恢复</span>}
      {r.status === "active" && <ActionButton run={() => patchRun(r.id, { status: "paused" })}>暂停</ActionButton>}
      {!r.import_pending && r.status === "paused" && <ActionButton run={() => patchRun(r.id, { status: "active" })}>恢复</ActionButton>}
      {!r.import_pending && r.status === "archived" && !r.restore_blocked && (
        <ActionButton
          confirm={`恢复已归档的“${r.title}”？它会回到首页，有机器在线就开始派任务。`}
          run={() => patchRun(r.id, { status: "active" })}
        >
          恢复
        </ActionButton>
      )}
      {r.status !== "archived" && (
        <ActionButton
          className="btn small danger"
          confirm={`归档“${r.title}”？归档后不再显示在首页、不再派任务，档案和数据仍会保留。`}
          run={() => patchRun(r.id, { status: "archived" })}
        >
          归档
        </ActionButton>
      )}
    </span>
  );
}

function Params({ r }: { r: AdminRun }) {
  return (
    <Form
      name={`run-params-${r.id}`}
      className="adm-params"
      onSubmit={async (v) => {
        // 只传改了的：样本数、复用、落后轮数即使没变，传了也会被当成热改
        const body = Object.fromEntries(PARAMS.flatMap(([k]) => (Number(v[k]) !== r[k] ? [[k, Number(v[k])]] : [])));
        if (!Object.keys(body).length) return "没有改动";
        await patchRun(r.id, body);
        return "已保存";
      }}
    >
      {(busy) => (
        <>
          {PARAMS.map(([k, label, tip, min]) => (
            <Field key={`${k}-${r[k]}`} label={label} title={tip} name={k} type="number" step={1} min={min} required defaultValue={r[k]} />
          ))}
          <div className="btn-row">
            <button className="btn" disabled={busy}>
              保存参数
            </button>
          </div>
        </>
      )}
    </Form>
  );
}

function Overrides({ r }: { r: AdminRun }) {
  const current = Object.entries(parseJson<Record<string, unknown>>(r.config_overrides_json, {}));
  return (
    <>
      {current.length ? (
        <Table head={["覆盖项", numeric("值"), ""]}>
          {current.map(([k, v]) => (
            <tr key={k}>
              <td className="num" title={OVERRIDE_TIPS[k]}>
                {k}
              </td>
              <td className="num r">{String(v)}</td>
              <td className="btns">
                <ActionButton confirm={`删掉覆盖项 ${k}，改回 engine 的默认值？`} run={() => patchRun(r.id, { config_overrides: { [k]: null } })}>
                  删除
                </ActionButton>
              </td>
            </tr>
          ))}
        </Table>
      ) : (
        <p className="quiet">没有覆盖项，全按 engine 默认。</p>
      )}
      <Form
        name={`run-override-${r.id}`}
        className="adm-edit adm-override"
        resetOnSuccess
        onSubmit={async (v) => {
          const value = OVERRIDE_WORDS.includes(v.key) ? v.value.trim() : Number(v.value);
          if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error(`${v.key} 要填整数`);
          await patchRun(r.id, { config_overrides: { [v.key]: value } });
          return `已设 ${v.key}`;
        }}
      >
        {(busy) => (
          <>
            <select name="key" aria-label="覆盖项">
              {[...OVERRIDE_NUMBERS, ...OVERRIDE_WORDS].map((k) => (
                <option key={k} value={k} title={OVERRIDE_TIPS[k]}>
                  {k}
                </option>
              ))}
            </select>
            <input name="value" aria-label="值" placeholder="值" required />
            <button className="btn small" disabled={busy}>
              设置
            </button>
          </>
        )}
      </Form>
    </>
  );
}

function Notice({ r }: { r: AdminRun }) {
  return (
    <Form
      name={`notice-${r.id}`}
      className="form adm-notice"
      resetOnSuccess
      confirm={() => "公告会公开显示，发布后不能改也不能删。确定发布？"}
      onSubmit={async (v) => {
        await api(`/api/v1/admin/runs/${encodeURIComponent(r.id)}/notices`, {
          body: { kind: v.kind, body: v.body.trim(), ...(v.round ? { round: Number(v.round) } : {}) },
        });
        return "已发布";
      }}
    >
      {(busy) => (
        <>
          <div className="adm-pair">
            <label className="field">
              <span>类别</span>
              <select name="kind" defaultValue="note">
                {NOTICE_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {NOTICE[k]}
                  </option>
                ))}
              </select>
            </label>
            <Field label="轮次" name="round" type="number" min={0} step={1} placeholder="可不填" title="填了会在训练曲线上标一个小三角" />
          </div>
          <label className="field">
            <span>内容</span>
            <textarea name="body" required maxLength={2000} rows={3} placeholder="发生了什么、为什么、现在怎么样" />
          </label>
          <div className="btn-row">
            <button className="btn" disabled={busy}>
              发布
            </button>
          </div>
        </>
      )}
    </Form>
  );
}

function Exports({ r }: { r: AdminRun }) {
  const base = `/api/v1/admin/runs/${encodeURIComponent(r.id)}`;
  const links: [string, string, string][] = [
    [`${base}/telemetry?format=csv&from=${Math.max(0, r.current_round - 99)}`, "最近 100 轮运行数据", "CSV，一页最多 100 轮"],
    [`${base}/telemetry?from=0`, "从头的运行数据", "JSON，下一页从 next_from 继续"],
    [`${base}/evaluations?from=0`, "评测原始记录", "JSON，含复测和作废的；每页 20 个轮次"],
    [`/api/v1/admin/telemetry/tasks?run=${encodeURIComponent(r.id)}`, "近一天的任务", "JSON，含失败、取消和超时的任务"],
  ];
  return (
    <p className="adm-links">
      <span className="quiet">导出</span>
      {links.map(([href, text, tip]) => (
        <a key={href} href={href} target="_blank" rel="noopener" title={tip}>
          {text}
        </a>
      ))}
    </p>
  );
}

function RunRow({ r, open, toggle }: { r: AdminRun; open: boolean; toggle(): void }) {
  return (
    <li className="adm-run" data-open={open || undefined}>
      <div className="adm-run-head">
        <button type="button" className="adm-run-name" aria-expanded={open} onClick={toggle}>
          <b>{r.title}</b>
          <span className="num quiet">
            {r.game} · {r.arm}
          </span>
        </button>
        <span className="num">{roundText(r)}</span>
        <span>
          <Status s={r.status} />
          {r.verification_pause_reason && <small className="quiet"> {r.verification_pause_reason}</small>}
        </span>
        <span className="num quiet" title="派任务的优先级，大的先派">
          优先级 {r.priority}
        </span>
        <StatusActions r={r} />
      </div>
      {open && (
        <div className="adm-run-body ink-in">
          <div>
            <h4>参数</h4>
            <Params r={r} />
          </div>
          <div>
            <h4>覆盖项</h4>
            <Overrides r={r} />
          </div>
          <div>
            <h4>公告</h4>
            <Notice r={r} />
          </div>
          <div className="adm-run-foot">
            <Exports r={r} />
            <Link to="/runs/$id" params={{ id: r.id }}>
              打开档案
            </Link>
          </div>
        </div>
      )}
    </li>
  );
}

function NewRun() {
  const [game, setGame] = useState(GAME_CATALOG[0].game_id);
  const arms = GAME_CATALOG.find((g) => g.game_id === game)?.default_arms ?? [];
  return (
    <details className="twin adm-new">
      <summary>新建训练线</summary>
      <Form
        name="new-run"
        className="adm-params"
        resetOnSuccess
        confirm={(v) => `新建“${v.title.trim() || v.game + " " + v.arm}”？建好就是训练中，有机器在线会立刻开始派任务。`}
        onSubmit={async (v) => {
          const num = (k: string) => (v[k] === "" ? [] : [[k, Number(v[k])]]);
          const body = Object.fromEntries([
            ["game", v.game],
            ["arm", v.arm.trim()],
            ...(v.title.trim() ? [["title", v.title.trim()]] : []),
            ...["priority", "target_rounds", "samples_per_round", "reuse", "milestone_interval", "max_model_lag_rounds", "seed"].flatMap(num),
          ]);
          const { run } = await api<{ run: { id: string } }>("/api/v1/admin/runs", { body });
          return `已建好：${run.id}`;
        }}
      >
        {(busy) => (
          <>
            <Field label="标题" name="title" maxLength={80} placeholder="不填用棋种加规格" />
            <label className="field">
              <span>棋种</span>
              <select name="game" value={game} onChange={(e) => setGame(e.target.value)}>
                {GAME_CATALOG.map((g) => (
                  <option key={g.game_id} value={g.game_id}>
                    {gameSpec(g.game_id)?.name ?? g.display_name}
                  </option>
                ))}
              </select>
            </label>
            <Field key={game} label="规格" name="arm" list="admin-arms" required defaultValue={arms[0]} title="engine 不认识的规格，机器领到任务后会失败" />
            <datalist id="admin-arms">
              {arms.map((a) => (
                <option key={a} value={a} />
              ))}
            </datalist>
            <Field label="优先级" name="priority" type="number" step={1} defaultValue={10} required />
            <Field label="目标轮数" name="target_rounds" type="number" min={0} step={1} defaultValue={0} required title="0 表示一直训" />
            <Field label="每轮样本数" name="samples_per_round" type="number" min={512} step={1} defaultValue={65536} required />
            <Field label="复用次数" name="reuse" type="number" min={1} step={1} defaultValue={4} required />
            <Field label="评测间隔" name="milestone_interval" type="number" min={1} step={1} placeholder="按样本数自动" />
            <Field label="最大落后轮数" name="max_model_lag_rounds" type="number" min={0} step={1} defaultValue={32} required />
            <Field label="随机种子" name="seed" type="number" step={1} defaultValue={17} required />
            <div className="btn-row">
              <button className="btn" disabled={busy}>
                建训练线
              </button>
            </div>
          </>
        )}
      </Form>
    </details>
  );
}

export function RunsTab() {
  const q = useQuery({ ...adminQuery, refetchInterval: usePoll() });
  const [open, setOpen] = useState<string | null>(null);
  if (!q.data) return q.error ? <p className="quiet loading">加载失败：{q.error.message}</p> : <PagePending inline />;
  return (
    <Section id="a-runs" title="训练线">
      {q.data.runs.length ? (
        <ul className="adm-runs">
          {q.data.runs.map((r) => (
            <RunRow key={r.id} r={r} open={open === r.id} toggle={() => setOpen(open === r.id ? null : r.id)} />
          ))}
        </ul>
      ) : (
        <p className="quiet">还没有训练线。</p>
      )}
      <NewRun />
    </Section>
  );
}
