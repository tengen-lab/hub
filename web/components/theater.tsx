// 棋谱回放：步进、播放、拖动、着法表、键盘。
import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { buildTimeline, sideName, type Timeline } from "../boards";
import { replay, useStore } from "../store";
import type { ReplayItem } from "../types";
import { Measure } from "../ui";
import { Board, boardSize } from "./board";
import { GameSummary } from "./game-summary";

const SPEEDS = [
  ["慢", 1200],
  ["中", 650],
  ["快", 250],
] as const;

export function Theater() {
  const item = useStore(replay);
  const tl = useMemo(() => item && buildTimeline(item.game, item.record), [item]);
  return item && tl ? <Dialog key={item.record.game_id} item={item} tl={tl} /> : null;
}

function Dialog({ item, tl }: { item: ReplayItem; tl: Timeline }) {
  const { game } = item;
  const dlg = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const end = tl.frames.length - 1;
  const [ply, setPly] = useState(end);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [numbers, setNumbers] = useState(tl.spec.kind === "gomoku");
  const [coords, setCoords] = useState(true);
  const frame = tl.frames[ply];
  const { w, h } = boardSize(tl.spec, coords);

  useEffect(() => {
    dlg.current!.showModal();
  }, []);

  useEffect(() => {
    if (!playing) return;
    if (ply >= end) {
      setPlaying(false);
      return;
    }
    const t = setTimeout(() => setPly(ply + 1), SPEEDS[speed][1]);
    return () => clearTimeout(t);
  }, [playing, ply, end, speed]);

  useLayoutEffect(() => {
    const box = list.current!;
    const on = box.querySelector<HTMLElement>(".on");
    if (!on) {
      box.scrollTop = 0;
      return;
    }
    const top = on.offsetTop;
    if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - 30)
      box.scrollTop = top - box.clientHeight / 2;
  }, [ply]);

  // 关闭时先让棋盘淡出再真正关掉；不播动画（减少动态效果）时立刻关
  const shut = () => {
    const el = dlg.current!;
    if (el.dataset.closing) return;
    el.dataset.closing = "";
    const fading = el.getAnimations?.() ?? [];
    void Promise.allSettled(fading.map((a) => a.finished)).then(() => el.close());
  };

  const go = (to: number) => {
    setPlaying(false);
    setPly(Math.max(0, Math.min(end, to)));
  };
  const toggle = () => {
    if (!playing && ply >= end) setPly(0);
    setPlaying(!playing);
  };
  const key = (ev: KeyboardEvent) => {
    const to: Record<string, number> = { ArrowLeft: ply - 1, ArrowRight: ply + 1, Home: 0, End: end };
    if (ev.key in to) {
      ev.preventDefault();
      go(to[ev.key]);
    } else if (ev.key === " " && !(ev.target as Element).closest("button, input")) {
      ev.preventDefault();
      toggle();
    }
  };

  const label = `${tl.spec.name}，第${ply}手${ply ? `，${sideName(game, ply % 2 === 1)} ${tl.labels[ply - 1]}` : "，开局"}`;
  const count = (v: number) => frame.cells.filter((c) => c === v).length;
  const meta: [string, React.ReactNode][] = [];
  if (tl.spec.kind === "go" && frame.lost) meta.push(["被提子", `黑${frame.lost[0]} · 白${frame.lost[1]}`]);
  if (tl.spec.kind === "othello") meta.push(["盘面子数", `黑${count(1)} · 白${count(2)}`]);
  if (frame.captured) meta.push(["已吃子", frame.captured.length]);

  const step = (name: string, text: string, aria: string, to: number, off: boolean) => (
    <button type="button" data-th={name} aria-label={aria} disabled={off} onClick={() => go(to)}>
      {text}
    </button>
  );

  return (
    <dialog
      ref={dlg}
      className="theater"
      style={{ "--board-ratio": w / h } as React.CSSProperties}
      aria-labelledby="th-title"
      onClose={() => replay.set(null)}
      onCancel={(ev) => {
        ev.preventDefault();
        shut();
      }}
      onKeyDown={key}
      onClick={(ev) => ev.target === dlg.current && shut()}
    >
      <div className="th-stage">
        <div className="th-frame">
          <Board spec={tl.spec} frame={frame} numbers={numbers} coords={coords} label={label} ending={ply === end ? item.record.ending : undefined} />
          <div className="th-controls">
            <input
              type="range"
              id="th-range"
              min={0}
              max={end}
              value={ply}
              aria-label="拖动到任意一手"
              aria-valuetext={label}
              style={{ "--p": end ? `${(100 * ply) / end}%` : "0%" } as React.CSSProperties}
              onChange={(ev) => go(Number(ev.target.value))}
            />
            <div className="th-buttons">
              {step("first", "|‹", "回到开局", 0, ply === 0)}
              {step("prev", "‹", "上一手", ply - 1, ply === 0)}
              <button type="button" data-th="play" className="th-play" onClick={toggle}>
                {playing ? "暂停" : "播放"}
              </button>
              {step("next", "›", "下一手", ply + 1, ply === end)}
              {step("last", "›|", "跳到终局", end, ply === end)}
              <output className="num" id="th-ply">
                {ply} / {end}
              </output>
            </div>
          </div>
        </div>
      </div>
      <aside className="th-side">
        <div className="th-head">
          <h2 id="th-title">{tl.spec.name}棋谱{item.demo && " · 示例"}</h2>
          <button type="button" autoFocus data-th="close" className="th-close" onClick={shut}>
            关闭
          </button>
        </div>
        <GameSummary item={item} moves={tl.total} />
        {meta.length > 0 && (
          <dl className="th-meta">
            {meta.map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        )}
        {tl.broken && (
          <p className="th-broken">
            这盘棋共<Measure value={tl.total} unit="手" />，可回放前<Measure value={tl.broken - 1} unit="手" />。
          </p>
        )}
        <div className="th-opts">
          {tl.spec.kind !== "xiangqi" && (
            <label>
              <input type="checkbox" checked={numbers} onChange={(ev) => setNumbers(ev.target.checked)} />{" "}
              显示手数
            </label>
          )}
          <label>
            <input type="checkbox" checked={coords} onChange={(ev) => setCoords(ev.target.checked)} /> 坐标
          </label>
          <button type="button" className="link" onClick={() => setSpeed((speed + 1) % SPEEDS.length)}>
            速度：{SPEEDS[speed][0]}
          </button>
        </div>
        <ol className="th-moves num" ref={list}>
          {tl.labels.map((l, i) => (
            <li key={i}>
              <button type="button" className={i + 1 === ply ? "on" : undefined} onClick={() => go(i + 1)}>
                <i>{i + 1}</i>
                {l}
              </button>
            </li>
          ))}
        </ol>
        <p className="th-keys">← → 逐手　Home End 首尾　空格 播放　Esc 关闭</p>
      </aside>
    </dialog>
  );
}
