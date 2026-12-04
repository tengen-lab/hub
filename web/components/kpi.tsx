import type { ReactNode } from "react";

/** 一格结论：名称、大数字，下面一张小图。 */
export function Kpi({ title, value, unit, children }: { title: ReactNode; value: ReactNode; unit?: ReactNode; children?: ReactNode }) {
  return (
    <div>
      <dt>{title}</dt>
      <dd><b className="num">{value}{unit && <small>{unit}</small>}</b>{children}</dd>
    </div>
  );
}

/** 构成条：每段长度是占比。 */
export function Strip({ label, parts }: { label: string; parts: { name: string; value: number; text: string; cls: string }[] }) {
  const shown = parts.filter((p) => p.value > 0);
  return (
    <span className="kpi-strip" role="img" aria-label={`${label}：${shown.map((p) => `${p.name} ${p.text}`).join("，")}`}>
      {shown.map((p) => <i key={p.name} className={p.cls} style={{ flexGrow: p.value }} title={`${p.name} ${p.text}`} />)}
    </span>
  );
}
