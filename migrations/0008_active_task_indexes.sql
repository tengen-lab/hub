CREATE INDEX task_leases_user_active ON task_leases(user_id) WHERE status = 'leased';
CREATE INDEX task_leases_evaluation_active ON task_leases(evaluation_id, role)
  WHERE status = 'leased' AND evaluation_id IS NOT NULL;
CREATE INDEX eval_results_state ON eval_results(status, run_id, milestone);
CREATE INDEX worker_nodes_state_seen ON worker_nodes(status, last_seen_at);
CREATE INDEX worker_nodes_owner_online ON worker_nodes(user_id) WHERE status IN ('online', 'idle');
CREATE INDEX worker_nodes_overview_order ON worker_nodes(
  CASE WHEN status = 'online' THEN 0 WHEN status = 'idle' THEN 1 ELSE 2 END, last_seen_at DESC
);
CREATE INDEX node_resumes_by_node ON node_resumes(node_id);
CREATE INDEX user_profiles_leaderboard ON user_profiles(approval_status, evals_contributed DESC, eval_matches_contributed DESC);
