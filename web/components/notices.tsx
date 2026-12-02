import { Link } from "@tanstack/react-router";
import { dayOf, NOTICE, timeOf, utcText } from "../format";
import type { Notice } from "../types";

export function NoticeList({ notices, withRun = true }: { notices: Notice[]; withRun?: boolean }) {
  return (
    <ol className="notices">
      {notices.map((n, i) => {
        const day = dayOf(n.occurred_at);
        const sameDay = i > 0 && dayOf(notices[i - 1].occurred_at) === day;
        return (
          <li key={n.id}>
            <span className="nt-day num">{sameDay ? "" : day.slice(5)}</span>
            <div className="nt-body">
              <p className="nt-meta">
                <span className={`nt-kind k-${n.kind}`}>{NOTICE[n.kind] ?? n.kind}</span>
                {withRun && (
                  <Link to="/runs/$id" params={{ id: n.run_id }}>
                    {n.run_title}
                  </Link>
                )}
                {n.round !== null && <span className="num">第 {n.round} 轮</span>}
                <time className="num" dateTime={n.occurred_at} title={utcText(n.occurred_at)}>
                  {timeOf(n.occurred_at)}
                </time>
              </p>
              <p>{n.body}</p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
