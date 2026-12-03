// 密钥列表和“只显示一次”的新密钥，接入页与管理页共用。
import { api } from "../api";
import { dayOf } from "../format";
import type { Me } from "../types";
import { ActionButton, Ago, Command, Stamp, Table } from "../ui";

export const FreshKey = ({ id, label, value }: { id: string; label: string; value: string }) => (
  <div className="note strong" id={id}>
    <p>{label}只显示这一次，请马上复制保存。</p>
    <Command text={value} />
  </div>
);

export const KeyTable = ({ list, consequence }: { list: Me["keys"]; consequence: string }) => (
  <Table head={["名称", "前缀", "创建时间", "过期时间", "最近使用", ""]}>
    {list.map((k) => (
      <tr key={k.id}>
        <td>{k.name || "未命名"}</td>
        <td className="num">{k.start || "tengen_"}…</td>
        <td>
          <Stamp t={k.createdAt} />
        </td>
        <td className="num">{k.expiresAt ? dayOf(k.expiresAt) : "不过期"}</td>
        <td>{k.lastRequest ? <Ago t={k.lastRequest} /> : "未使用"}</td>
        <td className="btns">
          <ActionButton
            className="btn small danger"
            confirm={`确定撤销“${k.name || "未命名"}”？${consequence}`}
            run={() => api(`/api/v1/account/keys/${encodeURIComponent(k.id)}`, { method: "DELETE" })}
          >
            撤销
          </ActionButton>
        </td>
      </tr>
    ))}
  </Table>
);
