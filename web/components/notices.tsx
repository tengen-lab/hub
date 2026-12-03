import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { dayOf, NOTICE, stampText, utcText } from "../format";
import type { Notice } from "../types";

/** 一行一条：日期、类型、正文、出处。默认只列最近几条。 */
export function NoticeList({
  notices,
  withRun = true,
  first = notices.length,
}: {
  notices: Notice[];
  withRun?: boolean;
  first?: number;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? notices : notices.slice(0, first);
  return (
    <>
      <ol className="notices">
        {shown.map((n) => (
          <li key={n.id}>
            <time
              className="num"
              dateTime={n.occurred_at}
              title={`${stampText(n.occurred_at)}（${utcText(n.occurred_at)}）`}
            >
              {dayOf(n.occurred_at).slice(5)}
            </time>
            <span className={`nt-kind k-${n.kind}`}>{NOTICE[n.kind] ?? n.kind}</span>
            <p>{n.body}</p>
            <span className="nt-from num">
              {withRun && (
                <Link to="/runs/$id" params={{ id: n.run_id }} search={{ tab: "train" }}>
                  {n.run_title}
                </Link>
              )}
              {n.round !== null && <span>第 {n.round} 轮</span>}
            </span>
          </li>
        ))}
      </ol>
      {notices.length > first && (
        <p className="btn-row">
          <button type="button" className="btn small" onClick={() => setAll(!all)}>
            {all ? "收起" : `更早的 ${notices.length - first} 条`}
          </button>
        </p>
      )}
    </>
  );
}
