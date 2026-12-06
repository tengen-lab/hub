// 存储用量：按训练线从大到小的占用条，点开看各类文件的份数和大小、哪些能清理、为什么留着。
// 清理一律先预览再确认，确认时带上的两个放行选项只来自预览结果。
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { adminStorageQuery, api } from "../api";
import type { StorageRun } from "../types";
import { numeric, PagePending, Stamp, Status, Table } from "../ui";
import { Kpi, Strip } from "./kpi";

interface Plan {
  file_ids: string[];
  count: number;
  bytes: number;
  rejected: { id: string; reason: string }[];
  makes_unrecoverable: boolean;
  unregistered_files: string[];
  unrecoverable_files: { id: string; run_id: string }[];
}
/** 文件种类，占用条按这个顺序由深到浅。 */
const names: Record<string, string> = {
  actor_model: "权重",
  resume: "续训存档",
  replay_chunk: "回放片段",
  shard: "棋谱分片",
  report: "评测报告",
};
const KINDS = Object.keys(names);
const reasons: Record<string, string> = {
  current_model: "当前对弈权重",
  resume_required: "续训要用",
  delta_base: "增量权重的基底",
  pending_shard: "棋谱待吸收",
  pending_audit: "等评测机抽检",
  rollback_shard: "存档回退要用",
  pending_evaluation: "待评测或校验",
  active_task: "有任务在用",
  model_lag: "仍在可用权重范围",
  shard_verification: "待吸收棋谱校验要用",
  report_history: "评测成绩和棋谱要用",
  deleting: "正在清理",
  deleted: "已清理",
  confirmation_required: "需要确认无法恢复",
  unregistered_confirmation_required: "需要确认删除未登记文件",
  unknown_file: "没有这个文件",
  registered: "已登记",
  orphan_too_new: "未满一天",
  unavailable: "状态已变更",
};
function size(n: number): [string, string] {
  return n >= 1e9 ? [(n / 1e9).toFixed(2), "GB"] : n >= 1e6 ? [(n / 1e6).toFixed(2), "MB"] : n >= 1e3 ? [(n / 1e3).toFixed(1), "kB"] : [String(n), "B"];
}
const bytes = (n: number) => size(n).join(" ");
const total = (r: StorageRun) => r.kinds.reduce((s, k) => s + k.bytes, 0);
const tone = (kind: string) => `res-tone tone-${Math.max(0, KINDS.indexOf(kind))}`;

/** 一行占用条：名称、按种类分段的条（长度相对最大的一行）、大小；点开看明细。 */
function Bar({
  name,
  extra,
  parts,
  max,
  open,
  toggle,
  children,
}: {
  name: ReactNode;
  extra?: ReactNode;
  parts: { name: string; value: number; cls: string }[];
  max: number;
  open: boolean;
  toggle(): void;
  children: ReactNode;
}) {
  const sum = parts.reduce((s, p) => s + p.value, 0);
  const label = parts.filter((p) => p.value > 0).map((p) => `${p.name} ${bytes(p.value)}`).join("，");
  return (
    <li className="stor-row" data-open={open || undefined}>
      <button type="button" className="stor-head" aria-expanded={open} onClick={toggle}>
        <span className="stor-name">
          <b>{name}</b>
          {extra}
        </span>
        <span className="stor-track" role="img" aria-label={label} title={label}>
          <span className="stor-fill" style={{ width: `${max ? (100 * sum) / max : 0}%` }}>
            {parts
              .filter((p) => p.value > 0)
              .map((p) => (
                <i key={p.name} className={p.cls} style={{ flexGrow: p.value }} />
              ))}
          </span>
        </span>
        <span className="stor-size num">{bytes(sum)}</span>
      </button>
      {open && <div className="stor-body ink-in">{children}</div>}
    </li>
  );
}

export function StoragePanel() {
  const q = useQuery({ ...adminStorageQuery, refetchOnWindowFocus: false });
  const [open, setOpen] = useState<string | null>(null);
  const [plan, setPlan] = useState<(Plan & { at: string }) | null>(null),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  async function clean(ids: string[], preview: boolean, allow = false, allowUnregistered = false, at = plan?.at ?? "") {
    setBusy(true);
    setMessage("");
    try {
      const result = await api<Plan>("/api/v1/admin/storage/cleanup", {
        body: { file_ids: ids, dry_run: preview, allow_unrecoverable: allow, allow_unregistered: allowUnregistered },
      });
      if (preview) setPlan({ ...result, at });
      else {
        setPlan(null);
        setMessage(
          `已清理 ${result.count} 份，${bytes(result.bytes)}。${result.rejected.map((r) => `${r.id}：${reasons[r.reason] ?? r.reason}`).join("、")}`,
        );
        await q.refetch();
      }
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const d = q.data;
  if (!d) return q.error ? <p className="quiet loading">存储用量读取失败：{q.error.message}</p> : <PagePending inline />;

  const affected = d.runs.filter((r) => r.files.some((f) => plan?.file_ids.includes(f.id)));
  const retained = affected.flatMap((r) => r.files.filter((f) => !f.can_delete && !plan?.file_ids.includes(f.id)));
  const runs = d.runs.filter((r) => total(r) > 0 || r.files.length).toSorted((a, b) => total(b) - total(a));
  const freeable = d.runs.reduce((s, r) => s + r.files.filter((f) => f.can_delete).reduce((t, f) => t + (f.stored_bytes ?? f.size_bytes), 0), 0);
  const byKind = KINDS.map((kind) => ({
    name: names[kind],
    cls: tone(kind),
    value: d.runs.reduce((s, r) => s + (r.kinds.find((k) => k.kind === kind)?.bytes ?? 0), 0),
  }));
  const max = Math.max(...runs.map(total), d.ladder_archives.bytes, d.inventory.orphan_bytes);
  const toggle = (key: string) => () => setOpen(open === key ? null : key);

  // 预览结果显示在点预览的那一行里
  const planPanel = (at: string) =>
    plan &&
    plan.at === at && (
      <div className="note" role="status">
        <p>
          将清理 {plan.count} 份，释放 {bytes(plan.bytes)}。
        </p>
        {plan.file_ids.map((id) => (
          <div className="num" key={id}>
            {id}
          </div>
        ))}
        {plan.rejected.map((r) => (
          <div key={r.id}>
            保留 {r.id} · {reasons[r.reason] ?? r.reason}
          </div>
        ))}
        {retained.length > 0 && (
          <details>
            <summary>保留 {retained.length} 份受保护文件</summary>
            {retained.map((f) => (
              <div key={f.id}>
                第 {f.round} 轮{names[f.kind]} · {reasons[f.protection!]}
              </div>
            ))}
          </details>
        )}
        {plan.unregistered_files.length > 0 && <p>这些文件没有登记，可能包含训练所需的权重或存档。</p>}
        {plan.makes_unrecoverable && <p>删除后这条线不能再接着训练</p>}
        <button
          disabled={busy || !plan.count}
          className="btn danger"
          onClick={() => void clean(plan.file_ids, false, plan.makes_unrecoverable, plan.unregistered_files.length > 0)}
        >
          {plan.unregistered_files.length ? "确认删除未登记文件" : "确认删除"}
        </button>{" "}
        <button disabled={busy} className="btn" onClick={() => setPlan(null)}>
          取消
        </button>
      </div>
    );

  return (
    <>
      <dl className="kpis stor-kpis">
        <Kpi title="总占用" value={size(d.total_bytes)[0]} unit={size(d.total_bytes)[1]}>
          <Strip label="按文件种类" parts={byKind.map((p) => ({ ...p, text: bytes(p.value) }))} />
        </Kpi>
        <Kpi title={<span title="按当前占用估算：每月前 10 GB 免费，其余每 GB 0.015 美元">每月费用</span>} value={`US$${d.monthly_usd.toFixed(2)}`} />
        <Kpi title="可以清理" value={size(freeable)[0]} unit={size(freeable)[1]} />
        <Kpi title="文件" value={d.total_files.toLocaleString("en-US")} unit="份" />
      </dl>
      {message && (
        <p className="msg" role="status">
          {message}
        </p>
      )}
      <p className="res-key stor-key">
        {KINDS.map((k) => (
          <span key={k}>
            <i className={`key ${tone(k)}`} />
            {names[k]}
          </span>
        ))}
      </p>
      <ul className="stor-list">
        {runs.map((r) => {
          const files = r.files.filter((f) => f.can_delete);
          const kept = [...r.files.reduce((m, f) => (f.protection ? m.set(f.protection, (m.get(f.protection) ?? 0) + 1) : m), new Map<string, number>())];
          return (
            <Bar
              key={r.id}
              name={r.title}
              extra={<Status s={r.status} />}
              parts={KINDS.map((k) => ({ name: names[k], cls: tone(k), value: r.kinds.find((x) => x.kind === k)?.bytes ?? 0 }))}
              max={max}
              open={open === r.id}
              toggle={toggle(r.id)}
            >
              {r.restore_blocked === 1 && <p className="note strong">恢复所需文件已删除，这条线不能再接着训练。</p>}
              <Table head={["文件", numeric("份数"), numeric("大小"), numeric("可清理"), numeric("可释放")]}>
                {KINDS.flatMap((kind) => {
                  const k = r.kinds.find((x) => x.kind === kind);
                  if (!k) return [];
                  // 逐份清单只列权重、存档和回放片段；棋谱分片和评测报告由服务器按保留期清理
                  const listed = r.files.some((f) => f.kind === kind);
                  const free = files.filter((f) => f.kind === kind);
                  return [
                    <tr key={kind}>
                      <td>{names[kind]}</td>
                      <td className="num r">{k.files}</td>
                      <td className="num r">{bytes(k.bytes)}</td>
                      <td className="num r">{listed ? free.length : "—"}</td>
                      <td className="num r">{listed ? bytes(free.reduce((s, f) => s + (f.stored_bytes ?? f.size_bytes), 0)) : "—"}</td>
                    </tr>,
                  ];
                })}
              </Table>
              {kept.length > 0 && (
                <p className="stor-kept">
                  <span className="quiet">留着</span>
                  {kept.map(([reason, n]) => (
                    <span key={reason}>
                      {reasons[reason] ?? reason} {n} 份
                    </span>
                  ))}
                </p>
              )}
              {r.files.length > 0 && (
                <>
                  <button
                    className="btn"
                    disabled={busy || !r.files.some((f) => f.kind === "actor_model" && f.can_delete)}
                    onClick={() =>
                      void clean(
                        r.files
                          .filter((f) => f.kind === "actor_model" && f.can_delete)
                          .slice(0, 500)
                          .map((f) => f.id),
                        true,
                        false,
                        false,
                        r.id,
                      )
                    }
                  >
                    清理可删的旧权重
                  </button>
                  {planPanel(r.id)}
                  <details className="twin">
                    <summary>逐份文件（{r.files.length}）</summary>
                    <Table head={[numeric("轮次"), "文件", numeric("大小"), "日期", "状态", "清理"]}>
                      {r.files.map((f) => (
                        <tr key={f.id}>
                          <td className="num r">{f.round}</td>
                          <td>{names[f.kind] ?? f.kind}</td>
                          <td className="num r">{bytes(f.stored_bytes ?? f.size_bytes)}</td>
                          <td>
                            <Stamp t={f.created_at} />
                          </td>
                          <td>
                            {f.status === "superseded"
                              ? "已被替代"
                              : f.status === "committed"
                                ? f.stored_bytes === null
                                  ? "桶中缺失"
                                  : "已提交"
                                : "待提交"}
                          </td>
                          <td>
                            {f.protection && reasons[f.protection]}
                            {f.can_delete && (
                              <button disabled={busy} className="btn small" onClick={() => void clean([f.id], true, false, false, r.id)}>
                                预览清理
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </Table>
                  </details>
                </>
              )}
            </Bar>
          );
        })}
        {d.ladder_archives.bytes > 0 && (
          <Bar
            name="天梯棋谱归档"
            parts={[{ name: "归档", cls: "res-tone tone-2", value: d.ladder_archives.bytes }]}
            max={max}
            open={open === "@ladder"}
            toggle={toggle("@ladder")}
          >
            <p>
              {d.ladder_archives.files} 份按月归档的天梯对局，只读不删。
            </p>
          </Bar>
        )}
        {(d.inventory.orphan_bytes > 0 || d.orphans.length > 0) && (
          <Bar
            name="桶内未登记"
            parts={[{ name: "未登记", cls: "res-tone tone-3", value: d.inventory.orphan_bytes }]}
            max={max}
            open={open === "@orphan"}
            toggle={toggle("@orphan")}
          >
            <p>
              {d.inventory.orphan_files} 份 · {bytes(d.inventory.orphan_bytes)}
              {d.inventory.checked_at && (
                <>
                  {" "}
                  · 最近核对 <Stamp t={d.inventory.checked_at} />
                </>
              )}
            </p>
            {d.orphans.length > 0 && (
              <button
                disabled={busy}
                className="btn"
                onClick={() =>
                  void clean(
                    d.orphans.map((f) => f.id),
                    true,
                    false,
                    false,
                    "@orphan",
                  )
                }
              >
                预览未登记文件清理
              </button>
            )}
            {planPanel("@orphan")}
          </Bar>
        )}
      </ul>
    </>
  );
}
