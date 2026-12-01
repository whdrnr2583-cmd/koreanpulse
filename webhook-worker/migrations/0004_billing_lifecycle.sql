-- Additive subscription identity/history and durable email delivery.
CREATE TABLE IF NOT EXISTS polar_subscription_state (
  subscription_id TEXT PRIMARY KEY,
  license_key TEXT NOT NULL,
  email TEXT NOT NULL,
  plan TEXT NOT NULL,
  status TEXT NOT NULL,
  active INTEGER NOT NULL,
  period_end INTEGER,
  access_end INTEGER,
  event_ms INTEGER NOT NULL,
  event_rank INTEGER NOT NULL,
  event_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_polar_state_license ON polar_subscription_state(license_key);
-- Preserve existing grants until their next authoritative lifecycle event.
-- Legacy rows have no known paid-through date; do not invent one or revoke them.
INSERT INTO polar_subscription_state(subscription_id,license_key,email,plan,status,active,period_end,access_end,event_ms,event_rank,event_id)
SELECT json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,'$.polar_subscription_id'),
  key,customer_email,plan,CASE WHEN active=1 THEN 'active' ELSE 'canceled' END,active,NULL,NULL,0,0,'legacy-import'
FROM licenses
WHERE json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,'$.provider')='polar'
  AND LENGTH(COALESCE(json_extract(CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END,'$.polar_subscription_id'),''))>0
ON CONFLICT(subscription_id) DO NOTHING;
CREATE TABLE IF NOT EXISTS license_email_outbox (
  delivery_id TEXT PRIMARY KEY,
  license_key TEXT NOT NULL,
  email TEXT NOT NULL,
  plan TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER,
  last_error TEXT
);
