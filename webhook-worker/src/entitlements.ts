/** Shared SQL for event application and charging: select the strongest unexpired grant. */
export const PLAN_PRIORITY_SQL = `CASE s.plan WHEN 'desk' THEN 3 WHEN 'analyst' THEN 2 ELSE 1 END DESC,
  s.event_ms DESC,s.subscription_id`;

export function effectivePlanSql(now: number): string {
  return `CASE WHEN is_lifetime=1 THEN plan ELSE COALESCE((SELECT s.plan FROM polar_subscription_state s
    WHERE s.license_key=licenses.key AND s.active=1 AND (s.access_end IS NULL OR s.access_end>${now})
    ORDER BY ${PLAN_PRIORITY_SQL} LIMIT 1),plan) END`;
}

export function validLicenseSql(now: number): string {
  return `active=1 AND (is_lifetime=1 OR NOT EXISTS(SELECT 1 FROM polar_subscription_state s WHERE s.license_key=licenses.key)
    OR EXISTS(SELECT 1 FROM polar_subscription_state s WHERE s.license_key=licenses.key AND s.active=1
      AND (s.access_end IS NULL OR s.access_end>${now})))`;
}
