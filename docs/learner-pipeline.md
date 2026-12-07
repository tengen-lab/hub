# 学习轮接续（v17）

学习节点训完一轮后，把这一轮放到后台交付（压缩、上传、`/complete`），GPU 接着训下一轮。本文是 hub 和客户端之间的约定。客户端版本 `client_version >= 17` 走本文的流程；14–16 版仍走旧的 `/tasks/:id/lookahead`，行为不变，直到 `min_client_version` 升到 17 后删除旧接口。

## 为什么改

旧流程在训练开始 10 秒时只问一次 `/lookahead`，而且预领的租约是单独拼的一份简化载荷。下面几种情况都会拒绝，上一轮只能同步交付：

- 那一刻棋谱不够；
- 下一轮要传完整权重：锚点轮、里程碑、存档到期，或上一轮本身是锚点；
- 有待复核的评测；
- 链上每隔一轮要回去重新规划交接。

拒绝原因也没有记录。新流程不再有单独的预领：下一轮就是一次普通的 `POST /api/v1/tasks/lease`，在上一轮训完、即将转入后台时发出，并声明“上一轮还在后台交付”。hub 用领普通学习租约的同一段代码构造这一轮，唯一的差别是按“上一轮提交之后”的状态来算。

## 什么时候请求

学习轮训完、转入后台交付时，客户端立刻调用 `POST /api/v1/tasks/lease`。请求体在普通字段之外加：

- `finalizing_lease_id`：正在后台交付的那份 `learn_round` 租约。
- `finalizing_learn`：这一轮实际训练的计数，`{ "rows_added": int, "samples_trained": int }`，与随后 `/complete` 报告里的值相同。hub 用它推算上一轮提交后的训练额度。
- `live_sessions`：照常上报，该会话的 `round` 为刚训完的轮次（等于上一轮租约的 `target_round`）。

前提：

- 这台机器的后台槽位只有这一份交付。有对弈分片仍在后台交付时，先等它交完。这次请求里没有点名的其他在途租约，hub 按普通规则回收。
- 带 `release_session` 的交接轮不进后台，照旧在前台交付。

上一轮交付期间，只要还要领任务，每次 `/tasks/lease`（包括 `/complete` 里的 `next`）都带上这两个字段。上一轮交完之后就不要再带。

hub 对这份租约的处理：

- 不回收这份租约，并把它记为新租约的 `predecessor_id`，同一台机器重叠的用时只算一次。
- 校验：`rows_added` 不超过上一轮分到的行数，`samples_trained` 不超过上一轮的样本上限，否则返回 400 `invalid_finalizing_learn`。

## 响应可能是什么

和普通 `/tasks/lease` 一样，按正常的派发顺序：复核、学习、抽检、评测、对弈。

1. **下一轮学习**：`learn_round`，`from_round` 等于上一轮的 `target_round`，`session_id` 为同一会话，带 `predecessor_id` 和 `sample_credit_from_session: true`。这份租约和普通学习租约是同一套构造，以下字段照常按轮次决定：
   - 里程碑：`is_milestone`；
   - 存档：`upload_resume`；
   - 交接：`release_session`；
   - 最后一轮；
   - 完整权重或 delta：`delta_base`。

   上一轮自己要传存档时，下一轮的存档计时从上一轮提交起算，不会连着两轮都传存档。
2. **别的任务**：例如待复核的评测（复核排在学习前面）。客户端在前台做完它；上一轮继续在后台交付。
3. **`lease: null`**：`reason` 和 `retry_after_sec` 与普通等待相同。棋谱真的不够时，这就是正常的学习等待：客户端照常按 `retry_after_sec` 轮询 `/tasks/lease`，上一轮仍在交付就继续带上两个字段。棋谱到齐后，hub 在上一轮提交前也能发下一轮。上一轮提交后，下一轮就是普通租约。

hub 写入时原子复核以下条件，任一不满足就不发：

- 上一轮仍在本机热会话上有效，没有交接标记；
- 训练线还停在上一轮之前；
- 本机没有别的在途租约（每台机器最多一份后台交付）；
- 分片仍待吸收，且不和上一轮重叠；
- 训练参数没有变。

上一轮在 hub 读取后、写入前提交时，这次不发，下一次请求按普通租约发。

## delta 锚点按轮次定义

第 M 轮的锚点，是 M 之前最后一个以完整权重提交的轮次。轮次严格按顺序提交，所以第 M−1 轮提交后锚点就确定了，持有会话的客户端自己就知道：

- 上一轮传了完整权重，锚点就是上一轮。上一轮虽然被允许传 delta、但退回了完整上传时，同样如此。
- 否则锚点和上一轮相同。

载荷里的 `delta_base` 是 hub 在发租约时的预计：

- `{ "round": A, "sha256": ..., "size_bytes": ... }`：锚点在发租约时已经提交。
- `{ "round": A }`，不带 `sha256` 和 `size_bytes`：锚点就是正在后台交付的上一轮。只发给 17 版及以上的客户端，因为旧客户端的 `DeltaBaseHint` 要求这两个字段。客户端用自己为第 A 轮上传的完整权重做基底，权重在本地缓存里按 sha256 查找。
- 没有 `delta_base`：这一轮必须传完整权重。包括锚点轮（`target_round % 16 == 0`）、里程碑、存档轮、距锚点已满 16 轮。

校验：

- **上传时**：客户端在上一轮 `/complete` 成功之后，才为这一轮申请 `actor_model` 上传。上一轮还没提交就申请 delta 上传，返回 409 `predecessor_not_completed`。`delta_base_sha256` 必须等于此刻已提交的锚点，且这一轮距锚点不满 16 轮，否则返回 409 `delta_base_unavailable`。这时客户端改传完整权重，这一轮不算失败。
- **交单时**：delta 权重的基底必须仍是训练线当前的锚点。

## 失败与回退

- 上一轮交付失败或过期后，下一轮交单返回 409 `predecessor_failed`，不会提交。客户端归还下一轮，丢弃本地会话。之后照常轮询，hub 从存档回退。
- 上一轮还在交付时，下一轮交单返回 409 `predecessor_not_completed`，客户端等上一轮交完再交。
- 回退（`epoch` 递增）时，触发器一并取消两份在途学习租约。

## 拒绝原因的记录

hub 没能接着发下一轮时，把原因写进上一轮租约的 `successor_wait`，只在原因变化时写一次。原因的取值：

- `waiting_for_shards`：棋谱不够；
- `lease_conflict`：写入时状态已变；
- `final_round`：上一轮已是最后一轮；
- `other_task:<kind>`：先派了别的任务；
- 普通等待的原因；
- 旧接口的拒绝原因。

上一轮提交时，原因写进该轮 `round_metrics.telemetry_json` 的 `successor_wait`，和已有的 `background_delivery` 并列，资源页可以直接显示。

## 客户端需要的改动（`hub_client_version` 升到 17）

- 不再调用 `/tasks/:id/lookahead`，去掉 `LOOKAHEAD_DELAY` 和训练中途的预领。训完一轮就转入后台交付，紧接着按上面的方式请求 `/tasks/lease`。
- 后台有学习轮在交付时，领到的任务可以是任何类型；学习轮按 `predecessor_id` 和 `from_round` 接在上一轮之后。
- delta 基底按“上一轮提交后的锚点”在本地解析，`delta_base` 可能不带 `sha256`。去掉 `moved_anchor` 和 `force_full`，也不再因为上一轮退回完整上传而归还下一轮。
- 这一轮的 `actor_model` 上传等上一轮 `/complete` 成功后再申请。收到 `predecessor_failed` 时归还这一轮并丢弃会话。
