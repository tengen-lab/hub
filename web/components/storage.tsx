import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api";
import { numeric, Section, Stamp, Table } from "../ui";

interface FileRow {
  id: string;
  round: number;
  kind: string;
  bytes?: number;
  size_bytes: number;
  stored_bytes: number | null;
  created_at: string;
  status: string;
  can_delete: boolean;
  protection: string | null;
  breaks_resume: number;
}
interface StorageRun {
  id: string;
  title: string;
  status: string;
  restore_blocked: number;
  kinds: { kind: string; files: number; bytes: number }[];
  files: FileRow[];
}
interface Overview {
  total_bytes: number;
  total_files: number;
  monthly_usd: number;
  runs: StorageRun[];
  inventory: {
    checked_at: string | null;
    orphan_files: number;
    orphan_bytes: number;
  };
  orphans: {
    id: string;
    object_key: string;
    size_bytes: number;
    uploaded_at: string;
  }[];
}
interface Plan {
  file_ids: string[];
  count: number;
  bytes: number;
  rejected: { id: string; reason: string }[];
  makes_unrecoverable: boolean;
  unregistered_files: string[];
  unrecoverable_files: { id: string; run_id: string }[];
}
const names: Record<string, string> = {
  actor_model: "权重",
  resume: "续训存档",
  shard: "棋谱分片",
  report: "评测报告",
};
const reasons: Record<string, string> = {
  current_model: "当前对弈权重",
  resume_required: "续训要用",
  pending_shard: "棋谱待吸收",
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
function bytes(n: number) {
  return n >= 1e9
    ? `${(n / 1e9).toFixed(2)} GB`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(2)} MB`
      : n >= 1e3
        ? `${(n / 1e3).toFixed(1)} kB`
        : `${n} B`;
}
export function StoragePanel() {
  const q = useQuery({
    queryKey: ["admin-storage"],
    queryFn: () => api<Overview>("/api/v1/admin/storage"),
    staleTime: Infinity,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchInterval: false,
  });
  const [plan, setPlan] = useState<Plan | null>(null),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  async function clean(ids: string[], preview: boolean, allow = false, allowUnregistered = false) {
    setBusy(true);
    setMessage("");
    try {
      const result = await api<Plan>("/api/v1/admin/storage/cleanup", {
        body: { file_ids: ids, dry_run: preview, allow_unrecoverable: allow, allow_unregistered: allowUnregistered },
      });
      if (preview) setPlan(result);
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
  const affected =
    d?.runs.filter((r) => r.files.some((f) => plan?.file_ids.includes(f.id))) ??
    [];
  const retained = affected.flatMap((r) =>
    r.files.filter((f) => !f.can_delete && !plan?.file_ids.includes(f.id)),
  );

  if (!d) return <p>{q.error?.message ?? "正在读取存储用量…"}</p>;
  return (
    <Section id="a-storage" title="存储用量">
      <p className="num">
        {bytes(d.total_bytes)} · {d.total_files} 份 · 预计每月 US${" "}
        {d.monthly_usd.toFixed(2)}
      </p>
      {d.runs.map((r) => (
        <details key={r.id} className="twin">
          <summary>
            {r.title} · {bytes(r.kinds.reduce((s, k) => s + k.bytes, 0))}
          </summary>
          {r.restore_blocked === 1 && (
            <p>恢复所需文件已删除，这条线不能再接着训练。</p>
          )}
          <p>
            {Object.entries(names)
              .map(([key, name]) => {
                const k = r.kinds.find((x) => x.kind === key);
                return `${name} ${k?.files ?? 0} 份（${bytes(k?.bytes ?? 0)}）`;
              })
              .join(" · ")}
          </p>
          {r.files.length > 0 && (
            <>
              <button
                className="btn"
                disabled={
                  busy ||
                  !r.files.some((f) => f.kind === "actor_model" && f.can_delete)
                }
                onClick={() =>
                  void clean(
                    r.files
                      .filter((f) => f.kind === "actor_model" && f.can_delete)
                      .slice(0, 500)
                      .map((f) => f.id),
                    true,
                  )
                }
              >
                清理可删的旧权重
              </button>
              <Table head={[numeric("轮次"), "文件", numeric("大小"), "日期", "状态", "清理"]}>
                {r.files.map((f) => (
                  <tr key={f.id}>
                    <td className="num r">{f.round}</td>
                    <td>{names[f.kind]}</td>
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
                        <button
                          disabled={busy}
                          className="btn small"
                          onClick={() => void clean([f.id], true)}
                        >
                          预览清理
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </Table>
            </>
          )}
        </details>
      ))}
      <p>
        桶内未登记 · {d.inventory.orphan_files} 份 ·{" "}
        {bytes(d.inventory.orphan_bytes)}{" "}
        {d.inventory.checked_at && (
          <>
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
            )
          }
        >
          预览未登记文件清理
        </button>
      )}
      {plan && (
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
            onClick={() =>
              void clean(plan.file_ids, false, plan.makes_unrecoverable, plan.unregistered_files.length > 0)
            }
          >
            {plan.unregistered_files.length ? "确认删除未登记文件" : "确认删除"}
          </button>{" "}
          <button disabled={busy} className="btn" onClick={() => setPlan(null)}>
            取消
          </button>
        </div>
      )}
      {message && <p role="status">{message}</p>}
    </Section>
  );
}
