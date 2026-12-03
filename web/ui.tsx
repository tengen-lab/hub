import { type InputHTMLAttributes, type ReactNode, type SubmitEvent, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { agoText, clock, elapsed, stampText, STATUS, utcText } from "./format";
import { toast, useNow } from "./store";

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
    <time className="num" dateTime={t} title={utcText(t)}>
      {agoText(t, now)}
    </time>
  ) : (
    <>—</>
  );
}
export function Since({ t }: { t: string }) {
  return <span className="num">{elapsed(useNow() - new Date(t).getTime())}</span>;
}
export const Clock = ({ east }: { east: number }) => <>{clock(useNow(), east)}</>;

// ---------------------------------------------------------------- 小件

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
  options: readonly (readonly [T, string])[];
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

export const Table = ({
  head,
  className = "",
  children,
}: {
  head: (string | { text: string; right: true })[];
  className?: string;
  children: ReactNode;
}) => (
  <div className="scroll">
    <table className={`ledger ${className}`}>
      <thead>
        <tr>
          {head.map((h, i) =>
            typeof h === "string" ? (
              <th key={i}>{h}</th>
            ) : (
              <th key={i} className="r">
                {h.text}
              </th>
            ),
          )}
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  </div>
);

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
  onSubmit,
  children,
}: {
  name: string;
  className?: string;
  resetOnSuccess?: boolean;
  onSubmit(values: Record<string, string>): Promise<string | void>;
  children: (pending: boolean) => ReactNode;
}) {
  const ref = useRef<HTMLFormElement>(null);
  const m = useMutation({ mutationFn: onSubmit });
  const submit = (ev: SubmitEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (m.isPending) return;
    const values = Object.fromEntries([...new FormData(ev.currentTarget)].map(([k, v]) => [k, String(v)]));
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
