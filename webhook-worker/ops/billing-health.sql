SELECT COUNT(*) licenses,SUM(active) active,SUM(period_calls) period_calls FROM licenses;
SELECT COUNT(*) pending_emails FROM license_email_outbox WHERE sent_at IS NULL;
SELECT COUNT(*) recipient_mismatch_pending FROM license_email_outbox o WHERE o.sent_at IS NULL
AND EXISTS(SELECT 1 FROM licenses l JOIN polar_subscription_state s ON s.license_key=l.key WHERE l.key=o.license_key AND l.active=1 AND s.active=1
AND (s.access_end IS NULL OR s.access_end>unixepoch()*1000))
AND NOT EXISTS(SELECT 1 FROM polar_subscription_state s WHERE s.license_key=o.license_key AND s.active=1
AND (s.access_end IS NULL OR s.access_end>unixepoch()*1000) AND LOWER(TRIM(s.email))=LOWER(TRIM(o.email)));
