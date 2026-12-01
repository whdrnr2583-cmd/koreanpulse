import { findByEmail, issueLicenseKey, type Plan } from './license';
import { sendLicenseEmail } from './email';
import type { PolarEnv, HandlerResult } from './polar';
import { PLAN_PRIORITY_SQL } from './entitlements';

function time(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : null;
}
interface Normalized { email: string; plan?: Plan; role?: string }

export async function applyPolarSubscription(env: PolarEnv, event: { type: string; timestamp?: unknown; data: Record<string, unknown> },
  id: string, normalized: Normalized): Promise<HandlerResult> {
  if (!id) return { ok: false, action: 'error', message: 'missing webhook id' };
  const seen = await env.DB.prepare('SELECT 1 FROM webhook_events WHERE webhook_id=?').bind(id).first();
  if (seen) return { ok: true, action: 'duplicate_ignored' };
  const { type, data } = event;
  const supported = ['subscription.created', 'subscription.active', 'subscription.updated', 'subscription.canceled',
    'subscription.uncanceled', 'subscription.revoked', 'subscription.past_due', 'subscription.cycled', 'subscription.resumed'];
  if (!supported.includes(type)) {
    await env.DB.prepare(`INSERT INTO webhook_events(webhook_id,event_name,action) VALUES(?,?,'ignored') ON CONFLICT(webhook_id) DO NOTHING`)
      .bind(id, type).run();
    return { ok: true, action: 'ignored' };
  }
  const subId = String(data.id ?? ''); let { email } = normalized;
  const eventMs = time(data.modified_at) ?? time(event.timestamp);
  if (!subId || eventMs === null) return { ok: false, action: 'error', message: 'invalid_subscription_identity_or_time' };
  const prior = await env.DB.prepare('SELECT license_key,plan,active,period_end,email FROM polar_subscription_state WHERE subscription_id=?')
    .bind(subId).first<{ license_key: string; plan: Plan; active: number; period_end: number | null; email: string }>();
  email = email || prior?.email || '';
  const candidate = prior ? null : await findByEmail(env.DB, email);
  // A new subscription can share a customer's existing key, but its state is
  // independent: ending an old subscription must not remove the newer grant.
  const plan = normalized.plan ?? prior?.plan;
  if (!plan) return { ok: false, action: 'error', message: 'unknown product; configure POLAR_PRODUCT_*' };
  const revoked = type === 'subscription.revoked'; const status = String(data.status ?? '');
  const periodEnd = status === 'past_due' && prior?.period_end !== undefined ? prior.period_end
    : time(data.current_period_end) ?? time(data.trial_end) ?? time(data.ends_at);
  let accessEnd = data.cancel_at_period_end === true || status === 'trialing' || status === 'past_due' ? periodEnd : null;
  for (const end of [time(data.ends_at), time(data.ended_at)]) {
    if (end !== null) accessEnd = Math.min(accessEnd ?? Infinity, end);
  }
  if (!revoked && ['active', 'trialing', 'past_due'].includes(status) && periodEnd === null) {
    return { ok: false, action: 'error', message: 'missing_subscription_period_end' };
  }
  const grace = status === 'past_due' && (prior?.active === 1 ||
    (candidate?.active === true && candidate.metadata.polar_subscription_id === subId));
  const active = !revoked && (['active', 'trialing'].includes(status) || grace) && periodEnd !== null && periodEnd > Date.now()
    && (accessEnd === null || accessEnd > Date.now());
  if (active && !email) return { ok: false, action: 'error', message: 'missing_subscription_email' };
  const existing = candidate && (active || candidate.metadata.polar_subscription_id === subId) ? candidate : null;
  const licenseKey = prior?.license_key ?? existing?.key ?? issueLicenseKey();
  const rank = revoked ? 2 : active ? 0 : 1; const now = Date.now(); const nowIso = new Date(now).toISOString();
  const meta = JSON.stringify({ provider: 'polar', polar_subscription_id: subId, ...(normalized.role ? { self_description: normalized.role } : {}) });
  // Only the first grant initializes a quota anchor. Updates/plan changes never refill it.
  const quotaStart = new Date(time(data.current_period_start) ?? now).toISOString();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO polar_subscription_state(subscription_id,license_key,email,plan,status,active,period_end,access_end,event_ms,event_rank,event_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(subscription_id) DO UPDATE SET
      email=excluded.email,plan=excluded.plan,status=excluded.status,active=excluded.active,period_end=excluded.period_end,access_end=excluded.access_end,
      event_ms=excluded.event_ms,event_rank=excluded.event_rank,event_id=excluded.event_id
      WHERE excluded.event_ms>polar_subscription_state.event_ms OR
      (excluded.event_ms=polar_subscription_state.event_ms AND excluded.event_rank>=polar_subscription_state.event_rank)`)
      .bind(subId, licenseKey, email, plan, revoked ? 'revoked' : status, active ? 1 : 0, periodEnd, accessEnd, eventMs, rank, id),
    // State can predate the first grant (e.g. incomplete). Check the actual license
    // within the same batch, before inserting it, rather than checking prior state.
    env.DB.prepare(`INSERT INTO license_email_outbox(delivery_id,license_key,email,plan)
      SELECT 'license-issued/'||s.license_key,s.license_key,s.email,s.plan FROM polar_subscription_state s
      WHERE s.subscription_id=? AND s.event_id=? AND s.active=1
        AND NOT EXISTS(SELECT 1 FROM licenses l WHERE l.key=s.license_key) ON CONFLICT(delivery_id) DO NOTHING`)
      .bind(subId,id),
    env.DB.prepare(`INSERT INTO licenses(key,plan,customer_email,active,created_at,period_calls,period_started_at,metadata,is_lifetime,deal_seq,updated_at)
      SELECT license_key,plan,email,1,?,0,?,?,0,NULL,? FROM polar_subscription_state
      WHERE subscription_id=? AND event_id=? AND active=1 ON CONFLICT(key) DO NOTHING`)
      .bind(nowIso, quotaStart, meta, nowIso, subId, id),
    env.DB.prepare(`UPDATE licenses SET
      active=CASE WHEN is_lifetime=1 THEN 1 ELSE EXISTS(SELECT 1 FROM polar_subscription_state s
        WHERE s.license_key=licenses.key AND s.active=1 AND (s.access_end IS NULL OR s.access_end>?)) END,
      plan=CASE WHEN is_lifetime=1 THEN plan ELSE COALESCE((SELECT s.plan FROM polar_subscription_state s
        WHERE s.license_key=licenses.key AND s.active=1 AND (s.access_end IS NULL OR s.access_end>?) ORDER BY ${PLAN_PRIORITY_SQL} LIMIT 1),plan) END,
      metadata=json_set(json_patch(metadata,?), '$.polar_subscription_id',COALESCE((SELECT s.subscription_id FROM polar_subscription_state s
        WHERE s.license_key=licenses.key AND s.active=1 AND (s.access_end IS NULL OR s.access_end>?)
        ORDER BY ${PLAN_PRIORITY_SQL} LIMIT 1),json_extract(metadata,'$.polar_subscription_id'))),updated_at=?
      WHERE key=(SELECT license_key FROM polar_subscription_state WHERE subscription_id=? AND event_id=?)`)
      .bind(now, now, meta, now, nowIso, subId, id),
    env.DB.prepare(`INSERT INTO webhook_events(webhook_id,event_name,license_key,action)
      SELECT ?,?,license_key,'applied' FROM polar_subscription_state WHERE subscription_id=? ON CONFLICT(webhook_id) DO NOTHING`)
      .bind(id, type, subId),
  ]);
  return { ok: true, action: 'applied' };
}

export async function deliverPendingPolarEmails(env: PolarEnv): Promise<void> {
  if (!env.RESEND_API_KEY || !env.RESEND_FROM) return;
  // Compare the recipient with a current grant at selection and atomic claim.
  // Never retarget the original delivery/idempotency key after an email change.
  const pending = await env.DB.prepare(`SELECT delivery_id FROM license_email_outbox o WHERE sent_at IS NULL AND lease_until<=?
    AND EXISTS(SELECT 1 FROM licenses l JOIN polar_subscription_state s ON s.license_key=l.key
      WHERE l.key=o.license_key AND l.active=1 AND s.active=1 AND (s.access_end IS NULL OR s.access_end>?)
        AND LOWER(TRIM(s.email))=LOWER(TRIM(o.email)))
    ORDER BY lease_until,attempts,delivery_id LIMIT 10`)
    .bind(Date.now(), Date.now()).all<{ delivery_id: string }>();
  for (const item of pending.results) {
    const now = Date.now();
    const row = await env.DB.prepare(`UPDATE license_email_outbox SET lease_until=?,attempts=attempts+1
      WHERE delivery_id=? AND sent_at IS NULL AND lease_until<=?
        AND EXISTS(SELECT 1 FROM licenses l JOIN polar_subscription_state s ON s.license_key=l.key
          WHERE l.key=license_email_outbox.license_key AND l.active=1 AND s.active=1 AND (s.access_end IS NULL OR s.access_end>?)
            AND LOWER(TRIM(s.email))=LOWER(TRIM(license_email_outbox.email)))
      RETURNING delivery_id,license_key,email,plan,attempts`)
      .bind(now + 120000, item.delivery_id, now, now).first<{ delivery_id: string; license_key: string; email: string; plan: Plan; attempts: number }>();
    if (!row) continue;
    const sent = await sendLicenseEmail(env, { to: row.email, license_key: row.license_key, plan: row.plan, delivery_id: row.delivery_id });
    if (sent.ok) {
      await env.DB.prepare('UPDATE license_email_outbox SET sent_at=?,lease_until=0,last_error=NULL WHERE delivery_id=?').bind(Date.now(), row.delivery_id).run();
    } else {
      await env.DB.prepare(`UPDATE license_email_outbox SET lease_until=?,last_error='delivery_failed' WHERE delivery_id=?`)
        .bind(Date.now() + Math.min(3600000,60000*2**Math.min(row.attempts-1,6)), row.delivery_id).run();
    }
  }
}
