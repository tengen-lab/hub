# 学习轮流水线：提交与发布分开（v17 设计稿）

本文取代 PR #12 的“接续租约”方案。行号指 `origin/main`（f30aca2）。

## 为什么改

PR #12 让同一条训练线同时存在两份学习租约。第二份建立在 hub 还没提交的状态上：会话、训练额度、锚点，以及下一轮归谁。Codex 评审（hub#12 REVIEW）列出的缺陷大多出自这一点：

- 冷启动会话被丢弃；
- 两份额度不一致；
- 后台交单的 `next` 回收前台租约；
- 写入竞争。

根因是轮次提交要等权重上传完。把两件事拆开，这类问题就不会出现。

## 机制

训练线的状态分成两个指针：

- **训练进度**：`current_round` 和锚点字段 `latest_actor_anchor_*`。在 `/complete` 时推进。
- **已发布权重**：`latest_actor_model_*`、`latest_actor_is_delta`，加新列 `latest_actor_model_round`。在权重文件核对通过后推进。对弈节点只看这个指针。

v17 学习节点训完第 M 轮后的步骤：

1. 本地打包权重，计算 sha256、大小；能传 delta 时，按租约里的 `delta_base` 算 delta。
2. 等自己第 M−1 轮的发布完成（本地后台任务）。
3. 调 `POST /tasks/:id/uploads` 登记权重。这一步就是声明：sha256、大小、`delta_base_sha256`，和今天一样。
4. 调 `POST /tasks/:id/complete`，报告里加 `"actor_model": "deferred"`，并照常带 `next`。hub 在这次请求里：
   - 提交本轮状态：轮次、额度、会话、指标、分片吸收、里程碑评测记录；
   - 用已登记的那条上传记录推进锚点；
   - 不检查 R2，也不推进已发布指针；
   - 按普通流程发下一轮。
5. 后台把文件 PUT 到 R2，然后调新接口 `POST /tasks/:id/publish`。hub 检查以下条件，全部满足时在同一事务里提交上传记录、推进已发布指针，并把后台计时写进该轮的 telemetry：
   - 租约已完成；
   - `epoch` 未变；
   - 上一轮已发布；
   - R2 对象大小与登记相符；
   - delta 基底已提交。
6. 要传存档时，发布之后照今天的异步流程上传存档，再调 `/resume`。

**唯一的新规则：每条训练线最多有一轮“已提交、未发布”。** 落点在提交上：第 M 轮 `/complete` 时，第 M−1 轮必须已发布，否则返回 409 `previous_round_unpublished`。下一轮的租约只能在本轮提交之后领，所以效果就是：第 M+1 轮要等第 M−1 轮发布后才能领到。学习节点在本地等自己的上传，不轮询 hub。

我没有按字面放在“领租约”上，原因是：

- 如果规则是“上一轮没发布就不发下一轮”，第 M 轮提交后必须等第 M 轮上传完才能领 M+1，训练和上传又变成串行。
- 如果规则是“M−1 轮已发布就可以领 M+1”，那么第 M 轮提交时第 M−1 轮可能还没发布，就会同时有两轮未发布。

放在提交上，两种情况都不会出现，等待时间也和放在领租约上一样。

这条规则取代 lookahead 和“一台机器一个后台槽位”的租约逻辑。这台机器的后台只有发布任务，下一轮由普通 `/tasks/lease`（或 `/complete` 的 `next`）领取。

## 八个依赖方

| # | 位置 | 今天的假设 | 改动 |
|---|---|---|---|
| 1 | 对弈租约 `src/scheduler.ts:1040-1043`（写入要求 `r.current_round = ?3` 且 `latest_actor_model_key` 已提交）；派单 `:1486-1567`（`model_round = run.current_round`，delta 基底取 `latest_actor_anchor_*`，`:1540-1551`）；`:1576` | 训练轮次就是已发布轮次 | 写入条件和 `model_round` 改用 `latest_actor_model_round`；delta 基底改为已发布权重那条上传记录的 `delta_base_key`，因为训练锚点可能已经前移到一轮未发布的完整权重 |
| 2 | 对弈预取 `src/scheduler.ts:1702-1777`（`:1741` 比较 `current_round`，`:1749-1770` 用锚点字段） | 同上 | 同上 |
| 3 | 学习的 `verify_models`：`actorModels` `src/scheduler.ts:304-316` 只取已提交权重 | 分片只用已发布权重产生 | 不变：对弈只能拿到已发布权重 |
| 4 | 锚点：交单 `src/scheduler.ts:2280-2288`（delta 必须基于当前锚点，提交时推进锚点）；上传核对 `src/uploads.ts:113-162`（基底必须是当前锚点且已提交） | 锚点在提交时已上传 | 交单逻辑不变，只是基于已登记的上传记录推进锚点。上传核对不变：按规则，第 M 轮登记上传时第 M−1 轮已发布，所以锚点（不晚于 M−1）一定已提交。锚点轮的上传天然排在后面 delta 的前面。`DeltaBaseHint` 的格式不变 |
| 5 | 里程碑评测：`src/scheduler.ts:2448-2454` 在提交时写 `eval_results.checkpoint_key` | 权重已上传 | 不变。评测租约用 `reference(e.checkpoint_key)` 登记文件（`:1290`），写入要求引用的文件都已提交（`:1036-1037`），所以评测会等到发布。保留标记触发器 `retain_new_evaluation`（`migrations/0016:256-261`）按 id 写在已登记的那条记录上，未发布期间受 `pending_evaluation` 保护 |
| 6 | 存档：延迟领链接 `src/uploads.ts:69-100` 和触发器 `grant_active_upload`（`migrations/0016:112-138`）；`commitResume` `src/scheduler.ts:2562-2608`（`actor_model_live`） | 同一轮的权重已提交 | 保留。顺序是先发布权重，再传存档 |
| 7 | 回退：`src/checkpoints.ts:14-44`；触发器 `rollback_training`（`migrations/0021:73-`） | — | 原则不变：存档之后的轮次一律丢弃，不管文件到没到。`rollbackIfUnavailable` 已经把 `latest_actor_model_*` 和锚点重置为存档轮的权重，再加一行 `latest_actor_model_round = latest_resume_round`。被丢弃的轮次如果晚到发布，会因 epoch 变了被拒；它的登记记录 24 小时后按 abandoned 清理 |
| 8 | 天梯 `src/public-ladder.ts:214-215`（要求 `u.status='committed'`）；存储视图 `storage_files`（`migrations/0021:13-66`）；清理 `sweepArtifacts` `src/uploads.ts:320-351`；管理页 | — | 不变。在途的登记记录只有在 `last_grant_at` 超过 24 小时（`ABANDONED_MS`）后才会被当作 abandoned 清理；里程碑轮的记录还受 `pending_evaluation` 保护。按新规则，未发布的轮次最多一轮，挂 24 小时意味着学习节点早已失效，此时训练线已经按 7 回退 |

另外两处要改，都有具体的失败场景：

- **完成后重领上传链接。** 上传链接 15 分钟过期（`src/storage.ts:4`）。今天领链接时租约还在执行，重试可以重领；新流程里重试发生在 `/complete` 之后。如果不放开，一次超过 15 分钟的重试就会变成整轮失败。改法：`uploads.ts:69-100` 和 `grant_active_upload`（新迁移）允许已完成的 `learn_round` 租约重领 `actor_model`，条件是 sha256 与已登记的一致、`epoch` 未变、该轮未发布。
- **`max_model_lag_rounds = 0`。** 学习要的分片必须由刚提交的这一轮权重产生，而对弈要等发布后才能拿到这份权重，所以这种设置下自然退化成串行。不需要特殊处理，写在这里说明预期。

## 失败情况

- **学习节点活着，但上传一直不成功。** 学习节点不能提交下一轮（规则），对弈继续用上一份已发布权重。客户端放弃上传后：
  1. 丢弃本地会话；
  2. 归还手上的下一轮租约（`/fail`）；
  3. 照常轮询。

  会话清空后，`rollbackIfUnavailable` 回退到存档轮。如果上传卡住而客户端一直不放弃，结果和今天同步交付卡住一样：租约一直靠心跳续着。由客户端的上传超时兜底，hub 不加计时器。
- **学习节点死了。** 会话超时后，走现有的 `rollbackIfUnavailable` 回到存档轮。丢失的轮次和今天一样，都是存档之后的那些。别的学习节点不可能接着一轮未发布的轮次干活：接手要么靠回退，要么要求存档已同步，而存档要求同轮权重已发布。
- **锚点轮上传慢。** 第 N 轮传完整权重时，第 N+1 轮照常训练。训完后等第 N 轮发布，多等的时间是 `max(0, 上传_N − 训练_{N+1})`。之后第 N+1 轮按已提交的锚点 N 登记 delta。这期间对弈继续用第 N−1 轮的权重。
- **里程碑轮、存档轮。**
  - 评测记录在提交时写入，评测租约等到权重发布才会发出（依赖方 5）。
  - 存档在发布之后上传；`resume_requested_at` 仍在提交时重置。
  - 交接轮（`release_session`）由 `commitResume` 释放会话，接手的节点要等存档到齐，和今天一样。
  - 最后一轮提交后训练线变为 `completed`，发布和存档仍然接受（条件是未归档），对弈不再派单。

## 兼容

- **不加版本闸门。** 开关就是报告里的 `"actor_model": "deferred"`。不带这个字段时，`/complete` 和今天完全一样：检查 R2、提交上传、在同一事务里推进已发布指针（`latest_actor_model_round = current_round`）。所以 v16 的轮次提交时总是已发布，新规则对它们恒成立。
- **v16 的 `/lookahead`（`src/scheduler.ts:1842-1997`）原样保留。** 它的父轮建立在已发布的轮次上：未发布的轮次不会被别的节点接手（见“学习节点死了”）。`min_client_version` 升到 17 后删除。
- **学习租约的构造代码不增加副本。** 只改对弈的读取（依赖方 1、2）。
- **对弈节点不受影响。** 它们看到的载荷格式不变，内容是已发布权重。
- **hub#11 的分片格式能力与本设计无关**，因为分片格式没有变化。

## 计时

hub#10 的 `foreground` / `background` 字段：

- `/complete` 的 timings 只含前台部分，不含上传。等待上一轮发布的时间记为 hub#10 的 `wait_predecessor`。
- `/publish` 的请求体带后台计时：`background`、`upload`、`upload_grant`。hub 在发布事务里写进该轮 `round_metrics.telemetry_json` 的 learner timings，hub#10 据此算 `background_transfer`。每轮多一次写入，和推进已发布指针放在同一个批次。

## 引擎要改的（`hub_client_version` 16 → 17）

1. **删除 lookahead 相关代码**：`Lookahead`、`ask_for_successor`、`LOOKAHEAD_DELAY`、`moved_anchor` / `force_full`，以及退回子租约的逻辑。
2. **学习轮按以下顺序进行**：训练 → 打包或算 delta → 等上一轮发布完成 → `/uploads` 登记 → `/complete`（`actor_model: "deferred"`，带 `next`）→ 运行领到的下一份任务。同时在后台执行：PUT → `/publish` → 需要时传存档并调 `/resume`。后台每次只有一个发布任务。
3. **发布失败的处理**：
   - 发布最终失败，或 `/publish` 返回 409 `stale_round`（已回退）时，丢弃该会话，对手上该线的学习租约调 `/fail`，然后照常轮询。
   - `/complete` 返回 409 `previous_round_unpublished` 时，等本地发布完成后重试。正常情况下不会出现。
4. **完成后重领链接**：上传链接过期时，对已完成的租约重领同一 sha256 的 `actor_model` 链接。
5. **计时**：等待上一轮发布记为 `wait_predecessor`；`/publish` 带后台计时（见上节）。
6. **协议**：`DeltaBaseHint` 和对弈载荷都不变。

## hub 实现清单（评审通过后再做）

- **迁移**：
  - `training_runs.latest_actor_model_round`，初值为 `current_round`；
  - `grant_active_upload` 放开完成后重领 `actor_model`。
- **`/complete` 的 deferred 分支**：不检查 R2、不提交上传，其余不变；同时加入前一轮已发布的检查。
- **新接口 `/publish`**。
- **对弈派单和预取**改读已发布指针（依赖方 1、2）。
- **`rollbackIfUnavailable`** 加一列。
- **测试**：本节“失败情况”里的每一项，以及 v16 行为不变。
