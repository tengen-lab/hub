# 管理接口

给代替管理员操作的 agent 看。网页管理页能看到全部设置的当前值，常用操作也能在网页上做，和这里是同一套接口；agent 代管时走这里。

## 先问再做

以下操作要先得到站长本人同意，再调用：

- 授予学习权限：`can_learn: true`，或邀请码的 `grants_learn: true`。有这个权限的账号能改动主力权重。
- 授予评测权限（`can_evaluate: true`）。
- 把 `registration_mode` 改成 `open`。
- 停用账号、归档或恢复训练线、裁定有争议的评测。
- 解除自动停用总闸、批准连续三次未通过的评测重新排队。
- 删除权重或存档。预览后先确认文件范围，归档线还要确认是否放弃恢复。

接口不会拦这些操作，靠调用的人遵守。

## 认证

```bash
HUB=https://tengen.atoma.one
KEY="$(op-personal read 'op://API Keys/Tengen Hub Admin Key/credential')"
curl -sS -H "authorization: Bearer $KEY" $HUB/api/v1/admin/state
```

- 管理密钥只能由管理员登录网页后，在管理页生成和撤销，有效期最长 365 天。用密钥不能再生成或撤销密钥。
- 管理密钥不能注册节点或领任务；显卡机器用的密钥不能调管理接口。不要把管理密钥放到显卡机器或 Colab 上。
- 账号被降权或停用后，它的管理密钥立刻失效。
- 不要打印密钥。密钥过期或被撤销时返回 401，请站长重新生成。

## 接口

请求和响应都是 JSON。写操作成功后会留下操作记录，记下用的是哪把密钥。

| 操作 | 请求 | 字段 |
|---|---|---|
| 看全部状态 | `GET /api/v1/admin/state` | 返回设置、用户、邀请码、训练线、节点；`comparisons` 为需四倍抽查的节点，`disputes` 列出有争议的两份成绩及其报告，`budget_probes` 列出最近 50 条自动涨搜横向探针记录 |
| 看存储 | `GET /api/v1/admin/storage` | 总占用、按线及文件种类的份数与字节数、逐份权重和存档的保护原因、最近核对的未登记对象。费用以当前占用估算，每月前 10 GB 免费，其余每 GB 0.015 美元 |
| 预览或执行清理 | `POST /api/v1/admin/storage/cleanup` | `file_ids` 为 1 到 500 个明确的文件 id，`dry_run` 必填。返回 `count`、`bytes`、`file_ids`、`rejected`、`makes_unrecoverable`、`unrecoverable_files` 和 `unregistered_files` |
| 看操作记录 | `GET /api/v1/admin/audit` | `limit` 1 到 200，默认 50；翻页用 `before=<上一页最后一条的 id>`。系统停用节点的操作为 `system.node.quarantine`，详情中 `source` 为 `system` |
| 审批、停用用户 | `POST /api/v1/admin/users/:id/approve` | `approval_status`：`pending`、`approved`、`rejected`、`suspended`；`can_learn`、`can_evaluate` 可选 |
| 建训练线 | `POST /api/v1/admin/runs` | 见下 |
| 暂停、恢复、归档、热改参数或评测间隔 | `PATCH /api/v1/admin/runs/:id` | `status` 可取 `active`、`paused`、`completed`、`archived`。`priority` 为整数，数值大的先派。`milestone_interval`、`samples_per_round`、`reuse` 为正整数，`target_rounds`、`max_model_lag_rounds` 为非负整数，`auto_scale_budget` 为布尔值（默认关闭，开启后在连续 `auto_budget_consecutive_k` 代里程碑内战纵向饱和时自动派发同权重横向探针，配对 95% 下界 > 50% 则沿 `K=16` 网格升档 `n_evals_full`）。`auto_budget_consecutive_k`（`1..10`，默认 `2`）、`auto_budget_max_evals`（`17..1025`，默认 `257`）、`auto_budget_probe_pairs`（`16..该棋种开局库上限`，默认 `go9=50`、`gomoku15_multirule=60`、`xiangqi=64`）均可按训练线热改，传 `null` 恢复默认。`config_overrides` 为对象，按补丁合并到现有覆盖项（字段传 `null` 删除）；变更 `n_evals_full` 时同步按 `(M_old+3)/(M_new+3)` 缩放各节点历史产行 EMA。改动会保留当前训练线批次与会话不回退，并在改动覆盖项或样本预算时促使下一轮保存续训存档；修改会写入操作记录 |
| 发公告 | `POST /api/v1/admin/runs/:id/notices` | `body` 必填，最多 2000 字；`kind`：`restart`、`preemption`、`opening_book`、`hyperparam`、`data`、`eval`、`note`（默认）；`round`、`occurred_at` 可选 |
| 准入方式、校验范围、客户端版本、花费单价、抽查比例 | `PATCH /api/v1/admin/settings` | `registration_mode`：`approval`、`invite`、`open`；`verification_mode`：`all`（全部校验，默认）、`external`（管理员节点免分片抽检与评测复核，仅校验外部节点）、`off`（全部关闭分片抽检与评测复核，仍保留棋规基本检查）。免检分片的根前向可改用对弈机写入的根输出，见下文“免检分片”；`gpu_rates`：按显卡型号（支持精确或子串匹配）映射每小时单价的对象，如 `{"NVIDIA A100-SXM4-40GB":8,"NVIDIA L4":2.5}`；`gpu_hour_rate`：未匹配卡型的兜底每小时单价，`null` 表示不兜底；`cost_currency`：`CNY`、`USD`；`cost_basis`：单价依据，会公开；`min_client_version`：非负整数，默认 3，调到 17 及以上后对弈任务才会要求免检生产者写入根输出；调高后，持有未存档会话的学习节点先跑完一轮交接、存档提交后才升级；最多晚一轮训练加一次存档上传，数据不够时还要等数据；`spot_check_prob`：0 到 1，正式评测通过后请另一台可用评测节点复测的概率。只改传了的字段 |
| 裁定争议评测 | `POST /api/v1/admin/evaluations/:id/resolve` | 用 `disputes` 中的 id。`decision` 可选 `first` 采用初测、`second` 采用复测、`discard` 均作废并重新排队 |
| 解除自动停用总闸 | `POST /api/v1/admin/verification/release` | 空对象。返回 `pending_review`，管理员逐项裁定，再用训练线接口恢复受影响的线 |
| 批准评测重新排队 | `POST /api/v1/admin/evaluations/:id/retry` | 空对象。id 取自 `blocked_evaluations` |
| 解除普通账号校验限制 | `POST /api/v1/admin/users/:id/verification/release` | 空对象。清零账号与名下所有节点的证据，适用于触发节点已删除的情况 |
| 建邀请码 | `POST /api/v1/admin/invites` | `note`、`max_uses`（默认 5）、`grants_learn`（默认否）、`code`（不填则自动生成） |
| 隔离、解除隔离节点 | `POST /api/v1/admin/nodes/:id/quarantine` | `quarantined`：`true` 或 `false` |
| 限制一台机器做哪些活 | `PATCH /api/v1/admin/nodes/:id/roles` | `roles`：允许的角色（`actor`、`evaluator`、`learner` 中不重复的几个），`null` 取消限制。不改机器自己申报的角色，派任务时只取两者交集；公开天梯不是角色，不受影响。写入操作记录。平时不用设，评测派给谁由下面的代价规则决定 |
| 看、改天元在公开天梯上的档位 | `GET`、`PUT /api/v1/admin/ladder/:game/tiers` | `PUT` 传 `evals`：1 到 8 个不重复的每步评估次数（1..100000），例如 `{"evals":[129,1025]}`。这是该棋种天元每一代的档位，立即生效：改之前进榜、还没定级的那一代马上让位（已下的盘和分数保留，不再加盘），最近评测完的一代按新档位进榜。只追加不改旧值，`history` 列出每次设置及生效时间，写入操作记录。没设过时天梯机按自己的 `--evals` 下 |
| 触发天梯棋谱归档 | `POST /api/v1/admin/ladder/archive` | `game`、`max_games`（默认 500，范围 1..500）、`retention_days`（默认 14，范围 1..3650）均可选。把尚未归档的 `ladder_games` 按月写入 R2 不可变 `.jsonl.gz` 分片，刷新各配对精选保留局，清理超过保留期的非精选明细，并记录操作审计 |

`self_check_failure` 显示最近一次设备自查或校验方对照失败的原因。每小时按训练线、轮次和规则比较最近 32 轮的胜和负。参与比较的两组中，每个有记录的结果类别合计期望盘数须达到 5；低于 0.001 除以参与比较节点数的 p 值，会让该训练线对此节点的分片执行四倍抽查。每次比较重新计算标记。

普通账号按人处理。账号的 `verification_reason` 是停用原因，`verification_node` 是触发节点。账号和每台节点分别累积证据，任一达到 ln(2 × 10⁶) 即达到停用条件。管理员按节点处理，阈值为 ln(10⁶)。解除普通账号的校验限制时，账号及名下所有节点的证据一起清零。

免检分片：学习任务（普通领取和预领）的每份分片带 `verification`。生产者在领任务这一刻的 `verification_mode` 下免检（`external` 下的管理员账号，或 `off` 下的所有人）记 `exempt`，其余记 `full`。字段缺省按 `full` 处理。`audit` 只表示旁路抽检的安排，学习节点不再据它判断是否免检。`exempt` 分片带有根输出成员时，v17 学习节点直接使用这些输出，只在后台做公式检查和少量根抽查；否则照旧做完整根前向。对弈任务按同一规则判断，只在生产者免检且 `min_client_version` ≥ 17 时带 `shard_format: 4`，这是 Hub 要求的格式，缺省表示要求格式 3。对弈机交单时上报实际写出的格式；例如 PyTorch 后端被要求 4 时仍可能写 3。入库、可读性配对和学习节点的处理都以上报值为准。分片格式即分片 `meta_json.schema_version`：旧格式为 3，带根输出为 4。上报字段为报告里的 `shard_format`，不报按 3 记。节点注册时在 `capabilities.shard_formats` 声明能读的格式，不声明只能读 3。学习、预取和抽检选分片时只选领取节点能读的格式；旁路抽检也只在有生产者以外、能读该格式的在线评测机时才延后；没有节点能读的分片留在待吸收，不拒收也不计证据。`min_client_version` 只决定何时开始写格式 4，不再负责读取安全。把它调回 17 以下时，待吸收的格式 4 分片没有节点能读；回退时要一并丢弃这些分片。两类租约的结果都在领取时定下：已经发出的租约保持原结论；切换 `verification_mode` 后，新的学习租约（包括预领）立即按新模式标记；与切换同一时刻正在发放的那一份租约可能仍按旧模式标记。校验模式不变时，预取接口给出的 `verification` 和随后领到这份分片的租约一致。`audit` 可能不同：预取不判断旁路抽检，正式租约可能另标 `deferred`。改严之前已按 `exempt` 吸收的分片不会补做抽检，这一点和改版前相同。v14 以下的学习节点领任务时不查生产者角色，`external` 下一律记 `full`。

| 校验结果 | 数据处理 | 对提交者的处理 |
|---|---|---|
| 已吸收，部分棋局重复 | 重复棋局计入 `games_skipped`，其余按确认数记贡献 | 只累积实际检验得到的 `log_e` |
| 留到下一轮、损坏或过期 | 延后或剔除该分片；回退前的迟交分片记为“权重已回退” | 不计证据 |
| 数值偏差 | 拒收并记录原因 | 累积 `log_e` |
| 违反规则或算术 | 拒收并记录原因 | 达到立即停用条件 |
| 校验方对照失败 | 学习任务失败，分片保持待吸收 | 本次不计证据 |

最近 24 小时内，至少两个提交单位达到停用条件且超过提交单位总数的一半，Hub 会暂停相关训练线和自动停用。普通账号名下的节点合计一个单位，管理员的每台节点各算一个。`gate.reason` 给出触发时的数量。其他训练线继续校验并累积证据，达到条件的节点进入 `verification_review`。解除总闸后重新计时，待复核节点由管理员确认停用或解除限制。

每份拒收的评测报告都会作废。有另一台可用评测节点时由它重测。同一里程碑连续三次被拒后只暂停该次评测，`blocked_evaluations` 列出原因。解除总闸、恢复训练线和批准重排都会写操作记录。

两处容易出错：

- 审批接口不传 `approval_status` 时按 `approved` 处理。只想改学习或评测权限时，也要把账号当前的状态一起传上。
- 公告发布后不能改也不能删，写错了只能再发一条更正。公告会公开显示，写给外行看：发生了什么、为什么、现在怎么样。

## 建训练线

```bash
curl -sS -X POST $HUB/api/v1/admin/runs \
  -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"title":"围棋 9 路 b3c128","game":"go9","arm":"b3c128"}'
```

`game` 和 `arm` 必填。棋种和常用的 `arm` 用 `GET /api/v1/games` 查；`arm` 不在服务端校验，填了 engine 不认识的规格，节点领到任务后会失败。

| 字段 | 默认 | 含义 |
|---|---|---|
| `title` | 棋种加规格 | 公开显示的标题 |
| `seed` | 17 | 随机种子 |
| `priority` | 10 | 派任务的优先级，大的先派 |
| `target_rounds` | 0 | 训到第几轮停；0 表示一直训，直到暂停或归档 |
| `samples_per_round` | 65536 | 每轮最多学多少条根样本，正整数 |
| `reuse` | 4 | 每个通过校验的新根局面可学几条，正整数 |
| `milestone_interval` | `1048576 / samples_per_round`，四舍五入，至少 1 轮 | 每隔多少轮保存一份里程碑权重并安排评测。每轮学 65,536 个局面时，默认每 16 轮一次 |
| `max_model_lag_rounds` | 32 | 棋谱所用权重最多允许落后几轮 |
| `config_overrides` | `{}` | 原样传给 engine 的配置覆盖。`eval_mcts_evals` 是里程碑评测（含复核）时天元每步的评估次数，不设时用 engine 天梯文件里的值（象棋 64）；评测和复核各自读任务里的覆盖项，改它要等手上的评测都复核完，以免一次评测按旧值下、按新值复核。热改 `max_considered_actions`（至少 2）或 `n_evals_fast`（至少 1）要求 `min_client_version ≥ 22` |

常规训练线建好就是 `active`，有节点在线会立刻开始派任务。

评测只派给装了对应引擎的节点：五子棋要 Rapfi，象棋要 Pikafish，9 路围棋要 KataGo。没有这样的节点时，评测会一直排着，训练不受影响。

能接的机器里，评测派给代价最小的那台（`src/planner.ts` 的 `evalCosts`）：代价 = 做完要多久 × 这段时间让出的其他工作占集群的份额。做完要多久用该机器同棋种近 7 天评测实测的每秒评估次数，没测过的按同型号显卡，再没有按已知机器的中位数。让出的工作：自对弈按它占全体自对弈产出的比例，公开天梯按它占在下天梯机器数的比例，两者同等看待；只做评测的机器代价为 0。来领评测的机器发现有一台空闲或只在做自对弈、代价至少低 15% 的机器时，就把评测留给那台；双方都不让出工作时，让给至少快 15% 且正空着的那台。评测排了 15 分钟还没人接，谁来领谁做。随机落子的试跑客户端（`rust-rollout`）只能领 `mini` 规格的训练线。同一条线使用同一种驱动。

## 出错时

| 状态码 | 含义 |
|---|---|
| 400 | 字段不对，看 `error` |
| 401 | 密钥无效、过期或已撤销 |
| 403 `admin_required` | 用的不是管理密钥，或账号已不是正常状态的管理员 |
| 404 | 用户、训练线或节点不存在 |


管理状态中每条训练线的 `supply` 给出学习每轮用时、每轮吸收份数、对弈每份用时、待吸收与在途份数、当前积压上限。初始目标为两轮棋谱。有实测后采用最近任务的指数平滑值（新样本占四分之一），按吸收速率乘在途时间、加 25% 余量和一轮储备。已派给学习任务的输入从待吸收队列移出，延后使用的分片在任务结束时重新计入。学习等棋时逐步多留至多一轮，再按权重允许落后的轮数限制总量。


### 归档与清理

先用 `dry_run: true` 看释放量和保留原因。执行时将选定的 id 原样放入 `file_ids` 并设置 `dry_run: false`。Hub 在标记删除时重新核对引用；审批后的每笔清理会记下操作人、文件 id、字节数和不可恢复的文件。

归档线允许清理所有文件。等待复核的内战对手权重会保留到复核结束，或到该次评测因本轮权重被清理而作废。删除最新可恢复的存档或它同轮的对弈权重，必须另传 `allow_unrecoverable: true`。缺少确认时，只跳过这些文件。删除后恢复接口返回 409 `archived_run_unrecoverable`。其他训练线始终保留这两类文件。已公布的战绩和样局随训练线继续显示。

每日盘点只统计未登记文件。删除预览中列于 `unregistered_files` 的文件须另传 `allow_unregistered: true`。仅传 `allow_unrecoverable` 时仍保留。Hub 执行时再次核对文件已上传满一天、尚未登记，并把此次确认记入操作记录。

## 运行数据

- `GET /api/v1/admin/runs/:id/telemetry?from=2&to=100&format=json` 按轮升序返回 `rounds`。两端轮次都包含在内，每页最多 100 轮。下页从 `next_from` 继续。CSV 使用 `format=csv`，下页起点在 `X-Next-From` 响应头，复杂字段保留为 JSON 单元格。
- `GET /api/v1/admin/runs/:id/evaluations?from=1&to=2000` 按轮次升序返回 `evaluations`：每次评测的完整记录，含复测和作废的，`summary`（评测汇总）、`matches`（原始战绩）、`opponents`、`eval_telemetry`、`verify_telemetry` 已解析成对象，另有评测者账号、节点、权重和报告在存储里的路径。两端轮次都包含在内，每页最多 20 个轮次，下页从 `next_from` 继续。公开档案 `/api/v1/runs/:id` 只带页面要用的整理后战绩，不带这些。样局不在这里，用公开的 `/api/v1/runs/:id/games`（从新到旧每页 8 轮，下一页是 `/games/before/<next>`）或 `/games/<轮次>`。
- `GET /api/v1/admin/telemetry/tasks?run=<id>&kind=self_play_batch&node=<节点>&since=2026-12-03T00:00:00Z` 返回租约保留期内已结束的任务，包括失败、取消和过期任务。过滤项均可省略，每页最多 100 项，按结束时间倒序。将返回的 `next.before`、`next.before_id` 原样放入下次查询。
- 客户端交任务或报失败时可传顶层 `timings`。耗时单位为秒，内存与传输量为字节，GPU 利用率为百分数。`gpu_model` 最多 96 个字符。`actor_backend` 是该任务实际使用的推理后端，例如 `native-cuda` 或 `ort-webgpu`，须匹配 `^[a-z0-9-]{1,32}$`。缺失或格式错误的观测在明细中显示为 null。节点的协议、engine 提交号与工作区状态、torch 和驱动版本取自领任务时的注册信息。
- 每轮 `actors[].actor_backends` 按节点列出本轮已吸收分片上报的后端，去重后按名称排序。没有上报时列表为空。节点列表中显卡旁的后端取自节点注册能力。
- `timings.self_check_outliers` 是本份自查抽样中超出容差的局面数，接受 0 到 64 的整数，越界或格式错误的值会丢弃。每轮 `actors[].self_check_outliers` 按节点累加已吸收分片的有效上报值，可以超过 64。节点在该轮没有有效上报时返回 `null`，上报的值全为 0 时返回 0。
- `timings.inference` 是推理用时（秒），已计入 `run`。计算各阶段合计和剩余耗时时只计一次。`timings.avg_inference_batch` 是实际送到显卡的平均批量。两项都接受非负数，可带小数。
- 每轮 `actors[].inference` 按节点累加已吸收分片上报的推理秒数，无有效上报时为 `null`。`actors[].avg_inference_batch` 只取上报了有效批量的分片，以各分片经校验的评估数为权重计算平均值。权重合计为零时返回 `null`。
- `learner` 是本轮学习节点的观测，`actors` 按提交节点汇总实际吸收的分片。评估数、盘数使用校验结果，局面数是这些分片登记的根局面数。平均旧几轮按分片数取平均，基准是学习前的权重轮次。GPU 利用率按有采样任务的时长加权。忙碌比例只用同时记录了 total 和 wait_before 的任务，算作 total ÷ (total + wait_before)。
- 每个任务的 `total` 从收到租约算到首次发出交单请求。空闲等待 `wait_before` 单列。`run` 用于对弈与评测，学习净计算用 `train`。校验细分为 `verify.replay`、`verify.recompute`、`verify.research`。学习轮另报（较新的客户端才有）：`p2p` 从局域网同伴、镜像拿文件或等同一文件的在途拉取，计入传输；`wait_predecessor` 训练完后等上一轮学习的后台交付（上传、交单和交单后的收尾）结束、腾出唯一的后台槽位；`setup` 本轮摄取前的准备（会话、resume 复制、分片链接，不含加载会话和自检）；`metrics` 新旧样本的训练指标；`diag` 梯度比例诊断和权重范数；`cleanup` 训练后停预解包线程、释放显存缓存。`foreground` 是这一轮自己的用时：从收到租约到交给后台交付，前台交付时到发出交单；`background` 是后台交付（压缩、上传、交单）本身的用时，两者相加等于 `total`。报了 `foreground` 时资源页直接用它算各段，不再按是否发过预领推断哪段上传与下一轮重叠；没报的旧客户端照旧推断。`verify_background` 是豁免分片在上一轮训练期间于后台校验的用时，与训练重叠，不计入任何阶段，也不从“其他”扣，资源页只在提示里列在校验旁边。资源页 `phases` 把 `wait_predecessor`（等上一轮交付，含交单后的收尾）单列为一段，`other_parts` 给出“其他”的细分（含 `publish`、`load_model` 和未计时的 `unlisted`），旧客户端不带这些字段时结构不变。重试耗时不再加进总和。`other_raw` 是 total 减去已记录的互斥环节，`other` 把负差额按零显示。
- 按轮的 `phases.wait` 从上轮发布算到本轮学习领单，含等棋谱和停机时间。比如 wait 为 10 秒，学习任务 total 为 50 秒，其中校验 5 秒、训练 35 秒、压缩传输 8 秒、其余 2 秒，则该轮校验占 5 ÷ 60 = 8.3%，训练占 35 ÷ 60 = 58.3%。下棋节点彼此并行，下棋用时不能叠加进这 60 秒。各阶段描述的是这一轮自己在前台执行的用时。客户端报了 `foreground` 时，各阶段按它计算；后台交付另报为 `phases.background_transfer`（即客户端量的 `background`），不计入各阶段，也不表示它已被下一轮完全掩盖。没报 `foreground` 的旧客户端沿用推断：Hub 记着本轮预领了下一轮（`background_delivery: true`）时，把产出压缩与上传（`compress` + `upload_grant` + `upload`）的合计记为 `phases.background_transfer`、不计入 `phases.transfer`。这种按合计推断只用于旧客户端。

Worker 每次请求记录一条结构化摘要，成功心跳和空闲领单按 10% 抽样，错误全量记录。只记匹配到的路由、状态、耗时、节点和租约编号及 D1 读写行数。关闭重复的自动调用日志。Cloudflare 按摄入的未压缩字节和保留量计费，付费套餐的共享额度为每账期 50 GB 摄入和 10 GB-month 存储，超出部分分别为每 GB 0.25 美元和每 GB-month 0.10 美元。[Cloudflare Observability 定价](https://developers.cloudflare.com/observability/pricing/)

## 导入已有训练

在 `POST /api/v1/admin/runs` 的普通建线参数中加入 `import`。必填的 `round` 是已完成轮次（正整数）。`total_evals`、`total_games`、`total_rows`、`samples_trained` 是非负整数，`total_flops` 是非负数。训练线以 `paused` 建立，立即显示导入的轮次和累计量。历史数据不记给任何账号。

`import.metrics` 可省略，最多 2,000 个点。每点含 `round`、`loss_total`、`loss_policy`、`loss_value`、`total_evals`、ISO 格式的 `created_at`，另可传秒数 `wall_sec`。轮次须递增且不超过导入轮次，累计评估须单调不减且不超过导入总量。局面平均学习遍数从导入后的下一轮起算。

1. 创建者在存档所在机器登录有学习权限的工作密钥，执行 `tengen import --run <id> --resume <resume.pt>`。客户端向 `POST /api/v1/tasks/import` 交 `node_id` 和 `run_id`。只允许创建者领取，每条线同时只有一份有效导入租约。失败或到期后可重领。
2. 返回的普通租约包含 `payload.kind="import"`、`run`、`config_overrides` 和 `round`。客户端核对规格、种子、轮次、每轮步数乘以实际每步条数，以及训练配置。通过后按学习节点的发布方式生成并上传 `actor_model` 和 `resume`。
3. 交单走 `POST /api/v1/tasks/:id/complete`。传 `next: null`，`report` 含 `kind:"import_done"`、`round`、`arm`、`seed`、`samples_per_round` 和 `config_overrides`。不符时返回 400 `import_mismatch`，`field` 指出要核对的项目。文件齐备后一次发布两份文件，学习余额为零，训练线仍为暂停。
4. 管理员确认后把训练线改为 `active`。首个学习任务从上传的存档恢复；后续轮次按原规则进入里程碑评测。文件尚未发布时，恢复会返回 409 `import_pending`。每条线只可导入一次。中断上传的暂存文件按普通未交成文件的保留期清理。
