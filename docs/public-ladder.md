# 公开天梯

公开天梯让各家引擎和天元的代表权重互相对局。对局由 engine 仓库的 `scripts/public_ladder.py` 在一台可信机器上运行，hub 只保存结果。

| 接口 | 谁能用 | 作用 |
|---|---|---|
| `GET /api/v1/ladder/:game` | 所有人 | 选手、按先后手汇总的战绩、比赛条件 |
| `GET /api/v1/ladder/games/:a/:b` | 所有人 | 两名选手之间的热表棋谱（近期与精选） |
| `GET /api/v1/ladder/archives/:game` | 所有人 | 按月归档的全量历史棋谱不可变分片列表（R2 `.jsonl.gz` 下载链接与 SHA-256） |
| `GET /api/v1/ladder/library/:game/:kind/:result/:ending/:opponent/:page` | 所有人 | 棋谱库。`kind` 是 `rivals`（天元对其他引擎）或 `checkpoints`（历代权重之间的样局）；`result` 是 `all`、`win`、`draw`、`loss`，从天元或较新的权重一侧算；`ending` 是 `all` 或 `board`（只看将死、困毙，不含认输、长将长捉等判负）；`opponent` 是对手名或 `all`。条件写在路径里，因为公开接口的缓存不看查询参数 |
| `GET /api/v1/ladder-runner/checkpoints/:game` | 有评测权限的节点密钥 | 每条在练的线当前参赛的一份权重和下载地址。已上榜的最新一代还有哪一档没定级，就继续给它：不到 100 盘，或误差没缩到目标。目标是网页显示的 ±（约 95% 半宽，相对全榜平均）不超过 50 分；或者只由这一档自己的对局决定的那部分误差不超过 40 分，剩下的来自对手本身的分数，再多下也缩不掉。算法见 `src/ladder-rating.ts`。各档都定级后才换成最近一个评测完成、文件还在的权重。这一代文件失效，或上榜超过 12 小时（某档没人下、或已在榜首榜尾误差缩不下去），也会换代。领单只派这份权重的对局。`archived` 列出已归档、不再安排对局的线 |
| `POST /api/v1/ladder-runner/lease` | 同上 | 分布式领单租约：按 `ladder_pairs` 124 位开局掩码和在途租约分配未下开的 `(pair, opening)`，支持多台评测机并行下棋且换机无缝续跑。没交过手的一对先下一组；之后按能缩小多少误差挑选，按当前分数一方预期得分超过 97% 的一对不再安排 |
| `POST /api/v1/ladder-runner/lease/renew` | 同上 | 续租当前节点持有的在途天梯租约 |
| `POST /api/v1/ladder-runner/results` | 同上 | 上传选手和对局，每次最多 100 盘；提交后自动释放对应租约；分布式节点可传 `ignore_conflicts: true` 按先到先得跳过已入库槽位 |
| `POST /api/v1/admin/ladder/archive` | 管理员 | 手动触发一次天梯棋谱归档到 R2 并清理非精选旧热表行（每小时 Cron 也会自动执行，并写入操作审计） |

- **一名选手是“引擎版本 + 每步计算量”。** 编号一旦用过，引擎和计算量就不能再改，否则返回 409。换版本或换计算量要用新编号。
- **重复上传不会重复计数。** `ladder_pairs.openings_lo` / `openings_hi`（合计 124 位非负位图，支持开局 `0..123`）配合原子条件写入永久记录每个开局是否已完局，即使老棋谱已归档进 R2 并从 D1 热表清理，重传或并发提交也绝不重复计数；汇总表 `ladder_pairs` 由触发器维护。
- **按月不可变分片归档与热表保留：** 超过 14 天的对局由定时任务按月压成不可变分片写入 R2（`ladder/archives/<game>/<YYYY-MM>/<chunk>.jsonl.gz`），永不覆写旧对象；D1 `ladder_games` 热表仅保留近 14 天全部对局以及每对含天元选手最多 6 盘代表局（胜/和/负各 2 盘，优先将死/困毙）。棋谱库对手总战绩直接由 `ladder_pairs` 汇总，不受热表裁剪影响。
- **算分在浏览器里做**，见 `web/public-ladder.ts`。改算法不用动数据。
- **加一个棋种：** 对局程序先支持它并上传，再把棋种加进 `web/pages/ladder.tsx`。
