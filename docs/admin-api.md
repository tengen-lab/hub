# 管理接口

给代替管理员操作的 agent 看。日常管理都走这里；网页只留审批、隔离和密钥这类应急操作。

## 先问再做

以下操作要先得到站长本人同意，再调用：

- 授予学习权限：`can_learn: true`，或邀请码的 `grants_learn: true`。有这个权限的账号能改动主力权重。
- 授予评测权限（`can_evaluate: true`）。
- 把 `registration_mode` 改成 `open`。
- 停用账号；归档训练线；裁定有争议的评测。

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
| 看全部状态 | `GET /api/v1/admin/state` | 返回设置、用户、邀请码、训练线、节点；`comparisons` 为需四倍抽查的节点，`disputes` 列出有争议的两份成绩及其报告 |
| 看操作记录 | `GET /api/v1/admin/audit` | `limit` 1 到 200，默认 50；翻页用 `before=<上一页最后一条的 id>`。系统停用节点的操作为 `system.node.quarantine`，详情中 `source` 为 `system` |
| 审批、停用用户 | `POST /api/v1/admin/users/:id/approve` | `approval_status`：`pending`、`approved`、`rejected`、`suspended`；`can_learn`、`can_evaluate` 可选 |
| 建训练线 | `POST /api/v1/admin/runs` | 见下 |
| 暂停、恢复、归档、调优先级 | `PATCH /api/v1/admin/runs/:id` | `status`：`active`、`paused`、`completed`、`archived`；`priority` 整数，大的先派 |
| 发公告 | `POST /api/v1/admin/runs/:id/notices` | `body` 必填，最多 2000 字；`kind`：`restart`、`preemption`、`opening_book`、`hyperparam`、`data`、`eval`、`note`（默认）；`round`、`occurred_at` 可选 |
| 准入方式、客户端版本、花费单价、抽查比例 | `PATCH /api/v1/admin/settings` | `registration_mode`：`approval`、`invite`、`open`；`gpu_hour_rate`：数字，`null` 表示不显示花费；`cost_currency`：`CNY`、`USD`；`cost_basis`：单价依据，会公开；`min_client_version`：非负整数，默认 2；`spot_check_prob`：0 到 1，正式评测通过后请另一台可用评测节点复测的概率。只改传了的字段 |
| 裁定争议评测 | `POST /api/v1/admin/evaluations/:id/resolve` | 用 `disputes` 中的 id。`decision` 可选 `first` 采用初测、`second` 采用复测、`discard` 均作废并重新排队 |
| 建邀请码 | `POST /api/v1/admin/invites` | `note`、`max_uses`（默认 5）、`grants_learn`（默认否）、`code`（不填则自动生成） |
| 隔离、解除隔离节点 | `POST /api/v1/admin/nodes/:id/quarantine` | `quarantined`：`true` 或 `false` |

`self_check_failure` 显示最近一次设备自查失败的原因。每小时按训练线、轮次和规则比较最近 32 轮的胜和负。参与比较的两组中，每个有记录的结果类别合计期望盘数须达到 5；低于 0.001 除以参与比较节点数的 p 值，会让该训练线对此节点的分片执行四倍抽查。每次比较重新计算标记。

节点的 `verification_reason` 记录校验停用原因。非管理员账号名下有节点因校验停用时，所有节点暂停领任务。管理员解除该节点隔离后，其累积证据清零。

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
| `evals_per_round` | 32000 | 每轮评估次数 |
| `evals_per_shard` | 16000 | 每个分片的评估次数 |
| `shards_per_round` | 2 | 每轮吸收几个分片 |
| `milestone_interval` | 32 | 每几轮评测一次。一次评测要和外部引擎下 120 到 360 盘 |
| `max_model_lag_rounds` | 32 | 棋谱所用权重最多允许落后几轮 |
| `max_pending_shards` | 12 | 最多积压几个没吸收的分片 |
| `config_overrides` | `{}` | 原样传给 engine 的配置覆盖 |

新训练线建好就是 `active`，有节点在线会立刻开始派任务。

评测只派给装了对应引擎的节点：五子棋要 Rapfi，象棋要 Pikafish，9 路围棋要 KataGo。没有这样的节点时，评测会一直排着，训练不受影响。随机落子的试跑客户端（`rust-rollout`）只能领 `mini` 规格的训练线。同一条线使用同一种驱动。

## 出错时

| 状态码 | 含义 |
|---|---|
| 400 | 字段不对，看 `error` |
| 401 | 密钥无效、过期或已撤销 |
| 403 `admin_required` | 用的不是管理密钥，或账号已不是正常状态的管理员 |
| 404 | 用户、训练线或节点不存在 |
