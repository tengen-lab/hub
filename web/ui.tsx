import { type InputHTMLAttributes, type ReactNode, type SubmitEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { agoText, cn, stampText, STATUS, utcText } from "./format";
import { toast, useNow } from "./store";

// ---------------------------------------------------------------- 棋局结束方式

/** 结束方式的描边小标签，跟在胜负印章后面读：棋盘上分出胜负用墨色，判负用赭黄，认输淡灰。 */
export const EndingTag = ({ kind, text }: { kind: "board" | "foul" | "resign" | "draw" | null; text: string }) =>
  kind && text ? <i className="end-tag" data-kind={kind}>{text}</i> : null;

// ---------------------------------------------------------------- 时间

export const Stamp = ({ t }: { t: string | null | undefined }) =>
  t ? (
    <time className="num" dateTime={t} title={utcText(t)}>
      {stampText(t)}
    </time>
  ) : (
    <>—</>
  );

export function Ago({ t }: { t: string | null | undefined }) {
  const now = useNow();
  return t ? (
    <time className="num unit-text" dateTime={t} title={utcText(t)}>
      {agoText(t, now)}
    </time>
  ) : (
    <>—</>
  );
}

// ---------------------------------------------------------------- 小件

/**
 * 数据一秒还没到时的占位：一枚黑子反复落在天元，放在正文空白处的中间。
 * inline 用在档案头已经出来、只有正文在等的地方，上下留白少一些。
 */
export function PagePending({ inline = false }: { inline?: boolean }) {
  const id = useId();
  return (
    <div className={inline ? "page-pending inline" : "page-pending"} role="status">
      <svg viewBox="0 0 100 100" aria-hidden="true">
        <defs>
          <radialGradient id={`${id}f`}>
            <stop offset="0.55" stopColor="#fff" />
            <stop offset="1" stopColor="#fff" stopOpacity="0" />
          </radialGradient>
          <mask id={`${id}m`}>
            <rect width="100" height="100" fill={`url(#${id}f)`} />
          </mask>
        </defs>
        <path className="pp-grid" mask={`url(#${id}m)`} d="M0 10h100M0 30h100M0 50h100M0 70h100M0 90h100M10 0v100M30 0v100M50 0v100M70 0v100M90 0v100" />
        <circle className="pp-star" cx="50" cy="50" r="2.6" />
        <g className="pp-stone">
          <circle className="pp-shadow" cx="51.2" cy="52.4" r="13" />
          <circle className="pp-disc" cx="50" cy="50" r="13" />
        </g>
      </svg>
      <span className="quiet">正在加载…</span>
    </div>
  );
}


export function Measure({ value, unit = "" }: { value: ReactNode; unit?: string }) {
  const [amount, scale] = typeof value === "number" ? cn(value) : [value, ""];
  return (
    <span className="measure">
      {amount}{(scale || unit) && <span className="measure-unit">{scale}{unit}</span>}
    </span>
  );
}

export function Status({ s, label, tone }: { s: string; label?: string; tone?: string }) {
  const [text, cls] = STATUS[s] ?? [s || "—", "mute"];
  return <span className={`st st-${tone ?? cls}`}>{label ?? text}</span>;
}

export const DemoChip = () => <span className="chip-demo">示例</span>;

/** 棋谱书式的版面：左侧竖排栏目名，右侧正文。 */
export const Section = ({
  id,
  title,
  note,
  children,
}: {
  id: string;
  title: string;
  note?: ReactNode;
  children: ReactNode;
}) => (
  <section className="sec" id={id}>
    <header className="sec-label">
      <h2>{title}</h2>
    </header>
    <div className="sec-body">
      {note && <p className="sec-note">{note}</p>}
      {children}
    </div>
  </section>
);

export function Seg<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, ReactNode])[];
  onChange(v: T): void;
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      <span>{label}</span>
      {options.map(([v, text]) => (
        <button key={v} type="button" data-value={v} aria-pressed={v === value} onClick={() => onChange(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

export const numeric = (text: string) => ({ text, right: true }) as const;

export const Table = ({
  head,
  className = "",
  children,
}: {
  head: (string | { text: string; right: true })[];
  className?: string;
  children: ReactNode;
}) => {
  const scroller = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const el = scroller.current!;
    const measure = () => setWide(el.scrollWidth > el.clientWidth);
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(el);
    observer.observe(el.firstElementChild!);
    return () => observer.disconnect();
  }, []);
  return (
    <div className="table-wrap">
      {wide && <p className="scroll-hint">左右滑动查看全部列 ↔</p>}
      <div
        ref={scroller}
        className={wide ? "scroll is-wide" : "scroll"}
        tabIndex={wide ? 0 : undefined}
        role={wide ? "region" : undefined}
        aria-label={wide ? "可横向滚动的表格" : undefined}
      >
        <table className={`ledger ${className}`}>
          <thead>
            <tr>
              {head.map((h, i) =>
                typeof h === "string" ? (
                  <th key={i} scope="col">{h}</th>
                ) : (
                  <th key={i} scope="col" className="r">{h.text}</th>
                ),
              )}
            </tr>
          </thead>
          <tbody>{children}</tbody>
        </table>
      </div>
    </div>
  );
};

export const Facts = ({ items }: { items: [string, ReactNode][] }) => (
  <dl className="facts">
    {items.map(([k, v]) => (
      <div key={k}>
        <dt>{k}</dt>
        <dd className="num">{v}</dd>
      </div>
    ))}
  </dl>
);

export function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast("浏览器不允许自动复制，请手动选中复制");
    }
  };
  return (
    <div className="cmd">
      <code>{text}</code>
      <button type="button" className="btn small" onClick={copy}>
        {copied ? "已复制" : "复制"}
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- 表单

export const Field = ({
  label,
  hint,
  ...input
}: { label: string; hint?: string } & InputHTMLAttributes<HTMLInputElement>) => (
  <label className="field">
    <span>{label}</span>
    <input {...input} />
    {hint && <small>{hint}</small>}
  </label>
);

/**
 * 提交函数返回成功文案，抛错则显示错误。没有用 React 19 的 form action：
 * 它在失败后也会清空输入框，登录输错密码就得重填邮箱。
 */
export function Form({
  name,
  className = "form",
  resetOnSuccess = false,
  confirm: question,
  onSubmit,
  children,
}: {
  name: string;
  className?: string;
  resetOnSuccess?: boolean;
  /** 风险大的改动先弹窗确认：返回要问的话，返回空则直接提交。 */
  confirm?(values: Record<string, string>): string | null | undefined | false;
  onSubmit(values: Record<string, string>): Promise<string | void>;
  children: (pending: boolean) => ReactNode;
}) {
  const ref = useRef<HTMLFormElement>(null);
  const m = useMutation({ mutationFn: onSubmit });
  const submit = (ev: SubmitEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (m.isPending) return;
    const values = Object.fromEntries([...new FormData(ev.currentTarget)].map(([k, v]) => [k, String(v)]));
    const ask = question?.(values);
    if (ask && !confirm(ask)) return;
    m.mutate(values, { onSuccess: () => resetOnSuccess && ref.current?.reset() });
  };
  return (
    <form ref={ref} className={className} data-form={name} onSubmit={submit}>
      {children(m.isPending)}
      <p className={m.isError ? "msg bad" : "msg"} role="status">
        {m.isError ? m.error.message : m.isSuccess ? m.data || "" : ""}
      </p>
    </form>
  );
}

/** 单按钮写操作：可先确认，失败时弹提示。 */
export function ActionButton({
  run,
  confirm: question,
  className = "btn small",
  disabled,
  children,
}: {
  run(): Promise<unknown>;
  confirm?: string;
  className?: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  const m = useMutation({ mutationFn: run, onError: (e) => toast(e.message) });
  return (
    <button
      type="button"
      className={className}
      disabled={disabled || m.isPending}
      onClick={() => (!question || confirm(question)) && m.mutate()}
    >
      {children}
    </button>
  );
}

export const DataTable = ({ head, rows }: { head: string[]; rows: (string | number)[][] }) =>
  rows.length ? (
    <details className="twin">
      <summary>查看数据表</summary>
      <Table head={head.map(numeric)}>
        {rows.map((r) => (
          <tr key={r[0]}>
            {r.map((c, i) => (
              <td key={i} className={i === 0 ? "num r" : "num r unit-text"}>
                {c}
              </td>
            ))}
          </tr>
        ))}
      </Table>
    </details>
  ) : null;
