// 四种棋盘的 SVG 绘制。
import { memo, type ReactNode, useId } from "react";
import { type Cell, CN, type Frame, type GameSpec, GO_LETTERS, isRed, LETTERS, XQ_FACE } from "../boards";
import { GLYPHS } from "../glyphs";

const C = 40; // 格距
const BLACK = 1;

const STARS: Record<number, number[]> = { 9: [2, 6], 13: [3, 9], 15: [3, 11], 19: [3, 9, 15] };

interface Props {
  spec: GameSpec;
  frame: Frame;
  numbers?: boolean;
  coords?: boolean;
  label: string;
  /** 只在终局那一帧传：将死、困毙时圈出输的一方的将帅 */
  ending?: string;
}

const Line = (p: { x1: number; y1: number; x2: number; y2: number; cls?: string }) => (
  <line className={p.cls ?? "bd-line"} x1={p.x1} y1={p.y1} x2={p.x2} y2={p.y2} />
);
const Label = ({
  x,
  y,
  cls,
  size,
  children,
}: {
  x: number;
  y: number;
  cls: string;
  size: number;
  children: ReactNode;
}) => (
  <text className={cls} x={x} y={y} fontSize={size} textAnchor="middle" dominantBaseline="central">
    {children}
  </text>
);
/** 全页共用的象棋字形，棋盘里用 <use> 引用，一页几十张棋盘也不重复 */
export const GlyphDefs = () => (
  <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
    <defs>
      {Object.entries(GLYPHS).map(([char, d]) => <path key={char} id={`glyph-${char}`} d={d} transform="scale(.01)" />)}
    </defs>
  </svg>
);
const Glyph = ({ char, x, y, cls }: { char: string; x: number; y: number; cls: string }) => <use className={cls} href={`#glyph-${char}`} x={x} y={y} />;
const seq = (n: number) => Array.from({ length: n }, (_, i) => i);

export function boardSize(spec: GameSpec, coords: boolean) {
  const cellBased = spec.kind === "othello";
  const pad = coords ? 44 : 30;
  const w = (cellBased ? spec.cols : spec.cols - 1) * C + pad * 2;
  const h = (cellBased ? spec.rows : spec.rows - 1) * C + pad * 2;
  return { pad, w, h };
}

export const Board = memo(function Board(props: Props) {
  const { spec, coords = true, label } = props;
  const { pad, w, h } = boardSize(spec, coords);
  const Inner = spec.kind === "xiangqi" ? Xiangqi : Stones;
  return (
    <svg className={`board board-${spec.kind}`} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={label}>
      <rect className="bd-wood" width={w} height={h} />
      <Inner {...props} coords={coords} pad={pad} w={w} h={h} />
    </svg>
  );
});

interface InnerProps extends Props {
  coords: boolean;
  pad: number;
  w: number;
  h: number;
}

// ---------------------------------------------------------------- 象棋

/** 炮位与兵位，画角标 */
const XQ_MARKS = [2, 7]
  .flatMap((r) => [1, 7].map((c) => [r, c]))
  .concat([3, 6].flatMap((r) => [0, 2, 4, 6, 8].map((c) => [r, c])));

/** 将死、困毙时被困住的将帅：最后一步是赢家走的，输家是另一色。 */
function doomedGeneral(frame: Frame, ending?: string) {
  if ((ending !== "mate" && ending !== "stalemate") || frame.last == null) return -1;
  const mover = frame.cells[frame.last];
  if (!mover) return -1;
  return frame.cells.indexOf(isRed(mover) ? "k" : "K");
}

function Xiangqi({ frame, coords, pad, w, h, ending }: InnerProps) {
  const X = (c: number) => pad + c * C;
  const Y = (row: number) => pad + row * C;
  const rank = (sq: number) => Y(9 - Math.floor(sq / 9));
  const doomed = doomedGeneral(frame, ending);
  return (
    <>
      <rect className="bd-frame" x={pad - 5} y={pad - 5} width={w - 2 * pad + 10} height={h - 2 * pad + 10} />
      {seq(10).map((r) => (
        <Line key={r} x1={X(0)} y1={Y(r)} x2={X(8)} y2={Y(r)} />
      ))}
      {seq(9).map((c) =>
        c === 0 || c === 8 ? (
          <Line key={c} x1={X(c)} y1={Y(0)} x2={X(c)} y2={Y(9)} />
        ) : (
          <g key={c}>
            <Line x1={X(c)} y1={Y(0)} x2={X(c)} y2={Y(4)} />
            <Line x1={X(c)} y1={Y(5)} x2={X(c)} y2={Y(9)} />
          </g>
        ),
      )}
      {[0, 7].map((t) => (
        <g key={t}>
          <Line x1={X(3)} y1={Y(t)} x2={X(5)} y2={Y(t + 2)} />
          <Line x1={X(5)} y1={Y(t)} x2={X(3)} y2={Y(t + 2)} />
        </g>
      ))}
      {XQ_MARKS.flatMap(([r, c]) =>
        [-1, 1]
          .filter((sx) => !((c === 0 && sx < 0) || (c === 8 && sx > 0)))
          .flatMap((sx) =>
            [-1, 1].map((sy) => {
              const x = X(c) + sx * 4;
              const y = Y(r) + sy * 4;
              return (
                <path
                  key={`${r}${c}${sx}${sy}`}
                  className="bd-line"
                  fill="none"
                  d={`M${x + sx * 6} ${y}H${x}V${y + sy * 6}`}
                />
              );
            }),
          ),
      )}
      {[..."楚河漢界"].map((char, i) => (
        <Glyph key={char} char={char} x={X([1.5, 2.5, 5.5, 6.5][i])} y={Y(4) + C / 2} cls="bd-river" />
      ))}
      {coords &&
        seq(9).map((c) => (
          <g key={c}>
            <Label x={X(c)} y={13} cls="bd-coord" size={12}>
              {c + 1}
            </Label>
            <Label x={X(c)} y={h - 13} cls="bd-coord" size={12}>
              {CN[9 - c]}
            </Label>
          </g>
        ))}
      {frame.from !== undefined && (
        <path className="bd-from" transform={`translate(${X(frame.from % 9)} ${rank(frame.from)})`} d="M-13 -7V-13H-7M7 -13H13V-7M13 7V13H7M-7 13H-13V7" />
      )}
      {frame.cells.map((pc, sq) => {
        if (!pc) return null;
        const x = X(sq % 9);
        const y = rank(sq);
        return (
          // 键里带上棋子：吃子时换了一枚，回放里会重新“落”一次
          <g key={`${sq}-${pc}`} className={`bd-piece ${isRed(pc) ? "is-red" : "is-black"}${sq === frame.last ? " is-new" : ""}`}>
            <circle className="bd-shadow" cx={x + 1.2} cy={y + 2.4} r={17.6} />
            <circle className="bd-disc" cx={x} cy={y} r={17.4} />
            <circle className="bd-ring" cx={x} cy={y} r={14.2} />
            <Glyph char={XQ_FACE[pc]} x={x} y={y} cls="bd-glyph" />
            {sq === frame.last && <circle className="bd-last-ring" cx={x} cy={y} r={18.4} />}
          </g>
        );
      })}
      {doomed >= 0 && (
        // 一笔圆相，留一道口子：将死朱砂、困毙墨色
        <circle className={`bd-doom ${ending}`} cx={X(doomed % 9)} cy={rank(doomed)} r={22} transform={`rotate(-70 ${X(doomed % 9)} ${rank(doomed)})`}>
          <title>{ending === "mate" ? "被将死" : "被困毙"}</title>
        </circle>
      )}
    </>
  );
}

// ---------------------------------------------------------------- 围棋 / 五子棋 / 黑白棋

function Stones({ spec, frame, numbers, coords, pad, w, h }: InnerProps) {
  const id = useId();
  const cellBased = spec.kind === "othello";
  const half = cellBased ? C / 2 : 0;
  const X = (c: number) => pad + c * C + half;
  const Y = (r: number) => pad + r * C + half;
  const at = (sq: number) => [X(sq % spec.cols), Y(Math.floor(sq / spec.cols))] as const;
  const radius = cellBased ? C * 0.42 : C * 0.475;
  const mid = (spec.rows - 1) / 2; // 天元
  const stars = STARS[spec.rows] ?? [];
  const occupied = frame.cells.flatMap((v: Cell, sq) => (v ? [{ v, sq, xy: at(sq) }] : []));
  const colName = (c: number) =>
    spec.kind === "go" ? GO_LETTERS[c] : cellBased ? LETTERS[c].toLowerCase() : LETTERS[c];
  return (
    <>
      <defs>
        <radialGradient id={`${id}b`} cx="36%" cy="30%" r="75%">
          <stop offset="0" stopColor="#5a5752" />
          <stop offset=".45" stopColor="#24221f" />
          <stop offset="1" stopColor="#0c0b0a" />
        </radialGradient>
        <radialGradient id={`${id}w`} cx="36%" cy="30%" r="80%">
          <stop offset="0" stopColor="#fffefa" />
          <stop offset=".6" stopColor="#f1ede1" />
          <stop offset="1" stopColor="#cfc8b6" />
        </radialGradient>
      </defs>
      {cellBased ? (
        <>
          <rect className="bd-felt" x={pad} y={pad} width={spec.cols * C} height={spec.rows * C} />
          {seq(spec.rows + 1).map((i) => (
            <g key={i}>
              <Line x1={pad} y1={pad + i * C} x2={w - pad} y2={pad + i * C} />
              <Line x1={pad + i * C} y1={pad} x2={pad + i * C} y2={h - pad} />
            </g>
          ))}
          {spec.rows === 8 &&
            [2, 6].flatMap((r) =>
              [2, 6].map((c) => (
                <circle key={`${r}${c}`} className="bd-star" cx={pad + c * C} cy={pad + r * C} r={3} />
              )),
            )}
        </>
      ) : (
        <>
          {seq(spec.rows).map((i) => (
            <g key={i}>
              <Line x1={X(0)} y1={Y(i)} x2={X(spec.cols - 1)} y2={Y(i)} />
              <Line x1={X(i)} y1={Y(0)} x2={X(i)} y2={Y(spec.rows - 1)} />
            </g>
          ))}
          <rect
            className="bd-frame"
            x={X(0)}
            y={Y(0)}
            width={(spec.cols - 1) * C}
            height={(spec.rows - 1) * C}
          />
          {stars.flatMap((r) =>
            stars.map((c) => <circle key={`${r}-${c}`} className="bd-star" cx={X(c)} cy={Y(r)} r={3.4} />),
          )}
          <circle className="bd-star" cx={X(mid)} cy={Y(mid)} r={4.6} />
        </>
      )}
      {coords &&
        seq(spec.cols).map((i) => (
          <g key={i}>
            <Label x={X(i)} y={cellBased ? 24 : 15} cls="bd-coord" size={12}>
              {colName(i)}
            </Label>
            <Label x={cellBased ? 24 : 15} y={Y(i)} cls="bd-coord" size={12}>
              {cellBased ? i + 1 : spec.rows - i}
            </Label>
            {!cellBased && (
              <>
                <Label x={X(i)} y={h - 14} cls="bd-coord" size={12}>
                  {colName(i)}
                </Label>
                <Label x={w - 15} y={Y(i)} cls="bd-coord" size={12}>
                  {spec.rows - i}
                </Label>
              </>
            )}
          </g>
        ))}
      {occupied.map(({ v, sq, xy: [x, y] }) => (
        <g key={`${sq}-${v}`} className={sq === frame.last ? "is-new" : undefined}>
          <circle className="bd-shadow" cx={x + radius * 0.08} cy={y + radius * 0.14} r={radius} />
          <circle cx={x} cy={y} r={radius} fill={`url(#${id}${v === BLACK ? "b" : "w"})`} />
        </g>
      ))}
      {frame.five && (
        <Line
          cls="bd-five"
          x1={at(frame.five[0])[0]}
          y1={at(frame.five[0])[1]}
          x2={at(frame.five[frame.five.length - 1])[0]}
          y2={at(frame.five[frame.five.length - 1])[1]}
        />
      )}
      {/* 手数和标记画在连五线之上 */}
      {occupied.map(({ v, sq, xy: [x, y] }) => {
        const n = numbers ? frame.order?.[sq] : 0;
        if (n)
          return (
            <Label
              key={sq}
              x={x}
              y={y + 0.5}
              cls={`bd-num ${v === BLACK ? "on-black" : "on-white"}${sq === frame.last ? " is-last" : ""}`}
              size={n > 99 ? 13 : 15}
            >
              {n}
            </Label>
          );
        if (sq === frame.last) return <circle key={sq} className="bd-last" cx={x} cy={y} r={5.4} />;
        if (frame.flipped?.includes(sq)) return <circle key={sq} className="bd-flip" cx={x} cy={y} r={3} />;
        return null;
      })}
    </>
  );
}
