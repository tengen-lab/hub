# 公开天梯

公开天梯让各家引擎和天元的代表权重互相对局。对局由 engine 仓库的 `scripts/public_ladder.py` 在一台可信机器上运行，hub 只保存结果。

| 接口 | 谁能用 | 作用 |
|---|---|---|
| `GET /api/v1/ladder/:game` | 所有人 | 选手、按先后手汇总的战绩、比赛条件 |
| `GET /api/v1/ladder/games/:a/:b` | 所有人 | 两名选手之间的热表棋谱（近期与精选） |
| `GET /api/v1/ladder/archives/:game` | 所有人 | 按月归档的全量历史棋谱（R2 `.jsonl.gz` 下载链接与 SHA-256） |
| `GET /api/v1/ladder/library/:game/:kind/:result/:ending/:opponent/:page` | 所有人 | 棋谱库。`kind` 是 `rivals`（天元对其他引擎）或 `checkpoints`（历代权重之间的样局）；`result` 是 `all`、`win`、`draw`、`loss`，从天元或较新的权重一侧算；`ending` 是 `all` 或 `board`（只看将死、困毙，不含认输、长将长捉等判负）；`opponent` 是对手名或 `all`。条件写在路径里，因为公开接口的缓存不看查询参数 |
| `GET /api/v1/ladder-runner/checkpoints/:game` | 有评测权限的节点密钥 | 每条在练的线最近一个评测完成的权重和下载地址；`archived` 列出已归档、不再安排对局的线 |
| `POST /api/v1/ladder-runner/lease` | 同上 | 分布式领单租约：按 `ladder_pairs.openings_mask` 和在途租约分配未下开的 `(pair, opening)`，支持多台评测机并行下棋且换机无缝续跑 |
| `POST /api/v1/ladder-runner/results` | 同上 | 上传选手和对局，每次最多 100 盘；提交后自动释放对应租约 |
| `POST /api/v1/admin/ladder/archive` | 管理员 | 手动触发一次天梯棋谱月度归档到 R2 并清理非精选旧热表行（每小时 Cron 也会自动执行） |

- **一名选手是“引擎版本 + 每步计算量”。** 编号一旦用过，引擎和计算量就不能再改，否则返回 409。换版本或换计算量要用新编号。
- **重复上传不会重复计数。** `ladder_pairs.openings_mask`（64 位位图）永久记录每个开局是否已完局，即使老棋谱已归档进 R2 并从 D1 热表清理，重传也绝不重复计数；汇总表 `ladder_pairs` 由触发器维护。
- **月度归档与热表保留：** 超过 14 天的对局由定时任务按月压成 `.jsonl.gz` 存入 R2（`ladder/archives/<game>/<YYYY-MM>.jsonl.gz`），D1 `ladder_games` 热表仅保留近 14 天全部对局以及每对含天元选手最多 6 盘代表局（胜/和/负各 2 盘，优先将死/困毙）。
- **算分在浏览器里做**，见 `web/public-ladder.ts`。改算法不用动数据。
- **加一个棋种：** 对局程序先支持它并上传，再把棋种加进 `web/pages/ladder.tsx`。
