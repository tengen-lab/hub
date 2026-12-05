-- 管理员对单台机器的角色限制：只允许它做其中几种活（actor、evaluator、learner）。NULL 表示不限制，按机器自己申报的角色。
ALTER TABLE worker_nodes ADD COLUMN admin_roles_json TEXT;
