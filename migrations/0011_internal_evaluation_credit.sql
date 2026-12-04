-- Past accepted evaluations already credited their external games.
WITH internal_credit AS (
  SELECT e.user_id, SUM(row.value->>'$.games') AS games
  FROM eval_results e, json_each(e.summary_json, '$.internal_rows') row
  WHERE e.status IN ('completed', 'disputed', 'reviewed') AND e.user_id IS NOT NULL
  GROUP BY e.user_id
)
UPDATE user_profiles AS p
SET eval_matches_contributed = eval_matches_contributed + internal_credit.games
FROM internal_credit
WHERE p.user_id = internal_credit.user_id;
