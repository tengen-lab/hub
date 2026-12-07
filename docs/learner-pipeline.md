# 学习轮流水线：提交与发布分开（v19 设计稿）

本文取代 PR #12 的“接续租约”方案，并按 hub#14 设计评审修订。行号指 `origin/main`（f30aca2）。hub 端已按本文实现（迁移 `0027_deferred_publish.sql`），引擎端按文末清单实现。

## 为什么改

PR #12 让同一条训练线同时存在两份学习租约，第二份建立在 hub 还没提交的状态上（会话、额度、锚点、下一轮归谁），评审列出的缺陷大多出自这一点。根因是轮次提交要等权重上传完。把“轮次已提交”和“权重已发布”拆开，这一类问题就不会出现。

## 机制

训练线有两个指针：

- **训练进度**：`current_round` 和锚点字段 `latest_actor_anchor_*`，在 `/complete` 时推进。
- **已发布权重**：`latest_actor_model_*` 和 `latest_actor_is_delta`，在权重文件核对通过后推进。已发布轮次不新增列，直接取已发布上传记录的轮次 `uploads.round`（`latest_actor_model_key` 为空时是 0）。导入线由现有的 `import_done` 写入模型指针（`src/scheduler.ts:2091-2097`），不需要别的写入者。对弈节点只看这个指针。

**何时延后发布：只在本会话还会继续训练、且训练线仍是 active 时延后。** 一轮结束后如果会话就此结束，后面没有可以重叠的训练，就照今天同步交付：先传权重（以及今天的流程要求的存档），再提交轮次、释放会话。目前有两种情况：

- 最后一轮（`target_rounds > 0` 且 `target_round = target_rounds`）；
- 交接轮（`release_session`）。

这样不会出现“训练线已 completed、权重永远等不来”，交接也不会被慢上传拖过会话存活期。hub 在 `/complete` 时按同一条件判断，拒绝不符合条件的延后请求（400 `deferral_not_allowed`）。

v19 学习节点训完第 M 轮、且本会话会继续时：

1. 本地打包权重，计算 sha256 和大小；能传 delta 时，按租约的 `delta_base` 算 delta。基底如果是本机刚登记、还在上传的完整权重，直接用本地那份打包文件，不重新打包。
2. 等自己第 M−1 轮的发布完成（本地后台任务）。
3. 调 `POST /tasks/:id/uploads` 登记权重（sha256、大小、`delta_base_sha256`），和今天一样。
4. 调 `POST /tasks/:id/complete`，报告里加 `"actor_model": "deferred"`，照常带 `next`。hub 在同一个事务里：
   - 提交本轮状态：轮次、额度、会话、指标、分片吸收、里程碑评测记录；
   - 用这条登记记录推进训练锚点；
   - 在租约回执里写下**发布回执** `publish: { epoch, upload_id }`，即本次选中的那条上传记录；
   - 不检查 R2，也不推进已发布指针。

   之后按普通流程发下一轮。
5. 后台把文件 PUT 到 R2，再调新接口 `POST /tasks/:id/publish`。
6. 需要传存档时，发布之后照今天的异步流程上传存档、调 `/resume`。存档不属于“发布”：存档慢或失败都不挡下一轮的提交，也不按发布失败处理。

**唯一的新规则：每条训练线最多一轮“已提交、未发布”。** 第 M 轮 `/complete` 时，第 M−1 轮必须已发布（已发布轮次 = `current_round`），否则返回 409 `previous_round_unpublished`。下一轮只能在本轮提交后领，所以第 M+1 轮的训练能和第 M 轮的上传重叠。同步交付的轮次遵守同一条规则。

v16 的预领子轮如果抢先交单，仍先返回 `predecessor_not_completed`：原有检查排在新检查之前，v16 观察到的错误码不变。这条规则取代 lookahead 和“一台机器一个后台槽位”的租约逻辑。

## 发布回执与 `/publish`

- **回执固定在提交事务里**，内容是 `epoch` 和那条上传记录的 `upload_id`。该记录在这次写入时必须仍是 `issued`；如果已被同一租约的新登记取代，整笔交单不生效（409 `artifact_registration_changed`）。之后重领链接和 `/publish` 都只认这一条记录。今天普通轮完成后，回执会替换租约原载荷，而且不带 epoch（`src/scheduler.ts:2017`，只有存档轮保留 epoch，`:2524`）；登记也可以被同一租约的新 sha 取代（`src/uploads.ts:178-182`）。所以必须用回执来区分。
- **完成后重领链接。** 链接 15 分钟过期（`src/storage.ts:4`）。对已完成租约，只对仍在等待发布的回执记录重签链接：沿用原大小、摘要和 delta 基底，只增加签发次数和时间，不改上传状态，也不走首次登记的替换和插入流程。没有待发布的记录可签时按实际情况答复：记录已发布返回 409 `already_published`，epoch 已变（回退）返回 409 `stale_round`；已发布的记录不受影响。
- **`/publish` 的检查**：
  - 回执 epoch 等于训练线当前 epoch；
  - 上一轮已发布；
  - R2 对象大小与登记相符；
  - delta 基底已提交。

  全部通过后，在一个事务里提交上传记录、推进已发布指针，并写入后台计时。只有回执记录在这次事务里由 `issued` 变为 `committed`，后两步才执行。
- **幂等。** 同一 epoch、同一条记录重复调用 `/publish` 返回成功，指针不回拨，计时也不重复写（例如前一次已成功但响应丢了）。回执 epoch 已落后时返回 409 `stale_round`，客户端的处理见“失败情况”。
- **资格。** 发布和重领与今天的延迟存档领链接用同一个资格条件（`src/uploads.ts:76-99`，触发器同上）：
  - epoch 未变；
  - 训练线未归档；
  - 没有因校验暂停；
  - `session_node` 为空或就是本节点；
  - 节点未被隔离；
  - 账号已批准、有学习权限、没有校验停用原因。

  节点停用只会取消在途租约，已完成的租约看不到这一变化，所以必须复查。

## 存储保护：只定义一次

新建视图 `pending_publish`：

- 内容是回执与上传记录的对应：回执 `epoch` 等于训练线当前 epoch、上传记录仍是 `issued` 的那条记录，以及它所在的租约。
- 三处清理都按它保护：
  - `storage_files` 增加保护原因 `pending_publish`。定时清理 `sweepArtifacts`（`src/uploads.ts:320-351`）和管理清理（`src/storage-admin.ts:146-194`）都读 `storage_files.protection`，因此一并生效。
  - 历史裁剪 `pruneTrainingHistory`（`src/uploads.ts:358-359`）跳过视图里的租约。
- 发布后记录变为 `committed`，转由现有的 `current_model` / `delta_base` 保护；epoch 回退后回执失配，保护自动解除。

## 八个依赖方

| # | 位置 | 改动 |
|---|---|---|
| 1 | 对弈租约：写入 `src/scheduler.ts:1040-1043`；派单 `:1486-1567`（`model_round`、delta 基底 `:1540-1551`）；`:1576` | 轮次、文件和基底都取自已发布上传记录：`uploads.round`、`latest_actor_model_key`、该记录自己的 `delta_base_key`。训练锚点可能已前移到一轮未发布的完整权重，所以基底不能再用锚点字段。写入条件 `r.current_round = ?3` 改为比较已发布轮次。轮差预算见下一节 |
| 2 | 对弈预取 `src/scheduler.ts:1702-1777` | 同 1 |
| 3 | 学习的 `verify_models`（`actorModels`，`src/scheduler.ts:304-316`） | 不变：分片只会用已发布权重产生 |
| 4 | 锚点：交单 `src/scheduler.ts:2280-2288`；上传核对 `src/uploads.ts:113-162` | 交单不变，基于登记记录推进锚点。上传核对不变：第 M 轮登记时第 M−1 轮已发布，锚点一定已提交。`DeltaBaseHint` 不变 |
| 5 | 里程碑评测 `src/scheduler.ts:2448-2454` | 不变。评测租约用 `reference(e.checkpoint_key)` 登记文件（`:1290`），写入要求文件都已提交（`:1036-1037`），所以评测会等到发布；天梯也只认已提交文件（`src/public-ladder.ts:214-215`） |
| 6 | 存档：`src/uploads.ts:69-100`、`grant_active_upload`、`commitResume` `src/scheduler.ts:2562-2608` | 保留“同轮权重已提交”这一前提，顺序是先发布、再传存档 |
| 7 | 回退：`src/checkpoints.ts:14-44`；`rollback_training`（`migrations/0021:73-`） | 不变。回退已把模型指针和锚点重置为存档轮的权重，已发布轮次随之回到存档轮。存档之后的轮次一律丢弃，不管文件到没到；它们的回执因 epoch 失配而作废 |
| 8 | 天梯、清理、管理页 | 只多出上面那一项保护，其余不变 |

## 对弈的轮差预算

对弈产生的分片，按训练进度判断是否过期（`src/scheduler.ts:2118`：`model_round < current_round − max_model_lag_rounds`）。对弈用的是已发布轮次，所以可用的轮差要先扣掉未发布的部分：

> 剩余轮差 = `max_model_lag_rounds − (current_round − 已发布轮次)`

现有的轮差判断改用剩余轮差，代替 `max_model_lag_rounds`：

- `supplyLimit`（`src/dispatch.ts:6-18`）；
- `shardFitsLag`（`src/dispatch.ts:36-46`）；
- `runSupply` 里的调用（`src/supply.ts:113-119`、`:132-137`）。

具体效果：

- 剩余轮差小于 0 时，分片一交回就是过期的，对弈不派单，等发布。
- 剩余轮差为 0 时，等同今天的零轮差：有学习轮在进行就等待，因为分片交回时会过期。

`max_model_lag_rounds = 0` 时：只要有一轮未发布，对弈就要等发布。学习不一定串行：结转额度足够时，下一轮不需要新分片也能开训。

## 下一轮的分片与后台预取（engine#22）

训练第 M 轮期间，没有别的学习租约占着分片：下一轮只在第 M 轮提交后才领。因此第 M 轮的 `/prefetch`（`src/scheduler.ts:1803-1830`）每次轮询都返回当时可用的待吸收分片（第 M 轮自己的除外），数量受预取上限（每次 32 个）约束；客户端在后台下载并预检这些分片。第 M+1 轮领到的分片从同一批待吸收分片里选出，不需要把下一轮的分片再交回预取。#12 里“预领的子租约占走分片、预取看不到”的空档不再存在。

仍会走前台检查的分片有两类：最后一次预取轮询之后、第 M+1 轮领取之前到达的；以及超出预取上限、没被预取到的。

第 M+1 轮训练时第 M 轮可能还在上传，此时 `current_round = M`，第 M+1 轮的预取照常走 `model_round = current_round + 1` 的分支。

## 失败情况

- **学习节点活着，但上传一直不成功。** 学习节点不能提交下一轮（规则），对弈继续用上一份已发布权重。客户端放弃发布（或收到 `stale_round`）后：
  - **依赖它的下一轮还在训练时**：客户端停掉执行器，执行器上的全部会话都随之结束。照常轮询后，hub 把这些训练线回退到各自的存档轮。
  - **在两份租约之间、或下一轮登记权重之前发现失败时**：只丢弃该 run、该 epoch 的会话，对手上依赖它的学习租约调 `/fail`，然后照常轮询。

  会话清空后，`rollbackIfUnavailable` 回退到存档轮。上传卡住而客户端一直不放弃时，和今天同步交付卡住一样，靠客户端的上传超时兜底。
- **学习节点死了。** 会话超时后，走现有的回退流程回到存档轮。丢失的轮次和今天一样。别的节点无法接着一轮未发布的轮次干活：接手要么靠回退，要么要求存档已同步，而存档要求同轮权重已发布。发布回执和登记记录在回退前都受保护。
- **锚点轮上传慢。** 第 N 轮传完整权重时，第 N+1 轮照常训练，并基于本地那份打包文件算好 delta。训完后等第 N 轮发布，多等 `max(0, 上传_N − 训练_{N+1})`，然后按已提交的锚点 N 登记。这期间对弈继续用第 N−1 轮的权重（受轮差预算约束）。
- **里程碑轮和存档轮**（不是最后一轮或交接轮时）：评测记录在提交时写入，评测租约等到发布后才发；存档在发布之后上传，`resume_requested_at` 仍在提交时重置。
- **最后一轮和交接轮**：同步交付，见“何时延后发布”。

## 兼容

- **不加版本闸门。** 开关就是报告里的 `"actor_model": "deferred"`。不带这个字段时，`/complete` 和今天完全一样，提交时就已发布，所以新规则对 v16 恒成立。
- **v16 的 `/lookahead`（`src/scheduler.ts:1842-1997`）原样保留**，`min_client_version` 升到 19 后删除。学习租约的构造代码不增加副本。
- **对弈载荷格式不变**，内容是已发布的权重。
- **hub#11 的分片格式能力与本设计无关。**

## 计时（对齐 hub#10）

- **前台**（`/complete` 的 timings）：包括打包压缩（`compress`）和首次登记（`upload_grant`），计入前台输出传输；等上一轮发布记为 `wait_predecessor`；`foreground` 包含以上各项。
- **后台**（`/publish` 请求体）：只算真正的后台上传和重领链接，即 `upload`、`upload_regrant` 和合计 `background`。hub 在发布事务里写进该轮 `round_metrics.telemetry_json`，hub#10 据此算 `background_transfer`。幂等重复的 `/publish` 不再写入。
- **与 hub#10 的配合（已完成）**：hub#10 在有后台计时时会把所有输出压缩和领链接时间排除出前台传输；对 deferred 轮次，`compress` 和 `upload_grant` 仍算前台传输，`background_transfer` 取 `published.background`。

## 引擎要改的（`hub_client_version` 18 → 19）

1. **删除 lookahead 相关代码**：`Lookahead`、`ask_for_successor`、`LOOKAHEAD_DELAY`、`moved_anchor` / `force_full`，以及退回子租约的逻辑。
2. **会话继续时**（不是最后一轮、没有 `release_session`）：
   - 前台：训练 → 打包或算 delta → 等上一轮发布 → `/uploads` 登记 → `/complete`（`actor_model: "deferred"`，带 `next`）→ 运行领到的任务。
   - 后台：PUT → `/publish`（带后台计时）→ 需要时传存档并调 `/resume`。
   - 后台每次只有一个发布任务。
3. **会话结束的轮次**（最后一轮、交接轮）照今天同步交付。
4. **delta 基底**：用本机刚登记、还在上传的那份完整权重打包文件；不要等 PUT 成功后写入缓存再找，那样会缓存未命中、重新打包。
5. **重领链接**：上传链接过期时，对已完成的租约再调一次 `POST /uploads`（`kind: actor_model`），hub 按回执里的记录重签；返回 `already_published` 说明已经发布过了，返回 `stale_round` 按回退处理。
6. **出错处理**：
   - `/publish` 返回 `stale_round`，或发布最终失败时：如果依赖它的下一轮还在训练，停掉执行器（全部会话随之结束），由 hub 回退这些训练线；如果是在两份租约之间、或下一轮登记权重之前发现的，只丢弃该 run、该 epoch 的会话，并对依赖它的学习租约调 `/fail`。
   - `/complete` 返回 `previous_round_unpublished` 时，等本地发布完成后重试。
   - 存档失败不算发布失败。
7. **计时**：按上一节填写。
8. **协议**：`DeltaBaseHint` 和对弈载荷都不变。

## hub 端实现

- **迁移 `0027_deferred_publish.sql`**：
  - 视图 `pending_publish`，并作为 `storage_files` 的保护原因；
  - 触发器 `pin_publish_receipt`：延后发布的交单在同一次写入里要求回执记录仍是 `issued`。
- **`/complete`**：
  - 报告带 `actor_model: "deferred"` 时，只认已登记的 `actor_model` 记录，不查 R2、不提交、不推进已发布指针，并在租约回执里写 `publish`。
  - 会话就此结束的轮次，或训练线不是 active 时，返回 400 `deferral_not_allowed`。
  - 所有学习轮都要求上一轮已发布，否则返回 409 `previous_round_unpublished`；这项检查排在 `predecessor_not_completed` 和 `round_already_advanced` 之后。
- **`POST /api/v1/tasks/:id/publish`**，请求体 `{ node_id, timings? }`，`timings` 可含 `upload`、`upload_regrant`、`background`。返回：
  - 200 `{ ok: true }`，包括幂等的重复调用；
  - 409 `stale_round`、`publish_not_allowed`、`previous_round_unpublished`、`delta_base_unavailable`；
  - 400 `missing_artifact`、`artifact_size_mismatch`、`publish_not_expected`。
- **重领链接**：`POST /tasks/:id/uploads`（`kind: actor_model`）对已完成租约只重签仍在等待发布的回执记录，不改状态；已发布返回 409 `already_published`，epoch 已变返回 `stale_round`，资格不符返回 `publish_not_allowed`。
- **对弈派单和预取**：从已发布上传记录取轮次、文件和 delta 基底；`runSupply` 用剩余轮差算 `limit_rows` 和 `fitsLag`。
- **`pruneTrainingHistory`**：跳过 `pending_publish` 里的租约。
- **计时**：已发布轮次的 telemetry 带 `published`；`overviewTelemetry` 据此把 `compress` 和 `upload_grant` 计入前台传输，`background_transfer` 取 `published.background`，`wait_predecessor`（hub#10）照常单列。
- **测试**：`test/learner-publish.test.ts`。
