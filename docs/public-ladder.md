# 公开天梯

公开天梯让各家引擎和天元的代表权重互相对局。对局由 engine 仓库的 `scripts/public_ladder.py` 在一台可信机器上运行，hub 只保存结果。

| 接口 | 谁能用 | 作用 |
|---|---|---|
| `GET /api/v1/ladder/:game` | 所有人 | 选手、按先后手汇总的战绩、比赛条件 |
| `GET /api/v1/ladder/games/:a/:b` | 所有人 | 两名选手之间的全部棋谱 |
| `GET /api/v1/ladder/library/:game/:kind/:result/:ending/:opponent/:page` | 所有人 | 棋谱库。`kind` 是 `rivals`（天元对其他引擎）或 `checkpoints`（历代权重之间的样局）；`result` 是 `all`、`win`、`draw`、`loss`，从天元或较新的权重一侧算；`ending` 是 `all` 或 `board`（只看将死、困毙，不含认输、长将长捉等判负）；`opponent` 是对手名或 `all`。条件写在路径里，因为公开接口的缓存不看查询参数 |
| `GET /api/v1/ladder-runner/checkpoints/:game` | 有评测权限的节点密钥 | 每条在练的线最近一个评测完成的权重和下载地址；`archived` 列出已归档、不再安排对局的线 |
| `POST /api/v1/ladder-runner/results` | 同上 | 上传选手和对局，每次最多 100 盘 |

- **一名选手是“引擎版本 + 每步计算量”。** 编号一旦用过，引擎和计算量就不能再改，否则返回 409。换版本或换计算量要用新编号。
- **重复上传不会重复计数。** 先手、后手、开局编号相同的一盘只记一次，汇总表 `ladder_pairs` 由触发器维护。
- **算分在浏览器里做**，见 `web/public-ladder.ts`。改算法不用动数据。
- **加一个棋种：** 对局程序先支持它并上传，再把棋种加进 `web/pages/ladder.tsx`。
