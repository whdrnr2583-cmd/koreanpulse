/**
 * D1-backed license store. Mirrors koreanpulse.license_postgres.PostgresLicenseStore
 * but in TypeScript over Cloudflare D1 (SQLite).
 *
 * Pricing v2 (2026-05-05) — workflow-priced 3-tier ladder:
 *   solo    — $29/mo, 2K queries, 5 watchlists, 30d archive, 1 alert channel
 *   analyst — $79/mo, 15K queries, 25 watchlists, 1y archive, 3 alert channels
 *   desk    — $249/mo, 100K queries, 100 watchlists, 1y archive, 5 alert channels, 3 seats
 *
 * Free Public Web (`/today`) is unauthenticated — no license object exists
 * for it. Deprecated plans (free / starter / indie / pro / enterprise)
 * remain in the CHECK constraint for back-compat with historical rows.
 *
 * Design Partner Lifetime ($299, 20 seats) maps to `analyst` plan with
 * `is_lifetime = 1`.
 */

import type { D1Database } from "@cloudflare/workers-types";
import { effectivePlanSql, validLicenseSql } from './entitlements';
import { monthlyWindowStart, timestamp } from './usage-window';

export type Plan =
  | "solo"
  | "analyst"
  | "desk"
  // Deprecated aliases — historical license rows / webhook payloads.
  | "free"
  | "starter"
  | "indie"
  | "pro"
  | "enterprise";

export interface License {
  key: string;
  plan: Plan;
  customer_email: string;
  active: boolean;
  created_at: string;
  period_calls: number;
  period_started_at: string;
  metadata: Record<string, unknown>;
  is_lifetime: boolean;
  deal_seq: number | null;
  updated_at: string;
}

export interface LicenseCheckResult {
  ok: boolean;
  code?: "missing" | "invalid" | "inactive" | "quota_exceeded";
  reason?: string;
  plan?: Plan;
  period_calls?: number;
}

/**
 * Plan call limit per monthly usage window. -1 = unlimited.
 * Active tiers: solo / analyst / desk. Deprecated aliases mirror Solo
 * limits so historical rows resolve sensibly.
 */
export const PLAN_CALLS_PER_MONTH: Record<Plan, number> = {
  solo: 2_000,
  analyst: 15_000,
  desk: 100_000,
  // Deprecated — back-compat aliases.
  free: 2_000,
  starter: 2_000,
  indie: 2_000,
  pro: 2_000,
  enterprise: 2_000,
};

interface LicenseRow {
  key: string;
  plan: string;
  customer_email: string;
  active: number;
  created_at: string;
  period_calls: number;
  period_started_at: string;
  metadata: string;
  is_lifetime: number;
  deal_seq: number | null;
  updated_at: string;
}

function rowToLicense(row: LicenseRow): License {
  let meta: Record<string, unknown> = {};
  try {
    meta = JSON.parse(row.metadata || "{}");
  } catch {
    meta = {};
  }
  return {
    key: row.key,
    plan: row.plan as Plan,
    customer_email: row.customer_email,
    active: row.active === 1,
    created_at: row.created_at,
    period_calls: row.period_calls,
    period_started_at: row.period_started_at,
    metadata: meta,
    is_lifetime: row.is_lifetime === 1,
    deal_seq: row.deal_seq,
    updated_at: row.updated_at,
  };
}

export async function getByKey(db: D1Database, key: string): Promise<License | null> {
  const row = await db
    .prepare("SELECT * FROM licenses WHERE key = ?")
    .bind(key)
    .first<LicenseRow>();
  return row ? rowToLicense(row) : null;
}

export async function findByEmail(db: D1Database, email: string): Promise<License | null> {
  // Returns most recently created. Case-insensitive match (LOWER(email)).
  const row = await db
    .prepare(
      `SELECT * FROM licenses
        WHERE LOWER(customer_email) = LOWER(?)
        ORDER BY created_at DESC
        LIMIT 1`,
    )
    .bind(email)
    .first<LicenseRow>();
  return row ? rowToLicense(row) : null;
}

/**
 * Validate + charge in one call. Mirrors the Python
 * `validate_license_or_raise` semantics but returns a result object
 * instead of raising — Worker handlers don't throw across boundaries.
 */
export async function validateAndCharge(
  db: D1Database,
  licenseKey: string | null | undefined,
  costUnits: number = 1,
): Promise<LicenseCheckResult> {
  if (!licenseKey || !licenseKey.trim()) {
    return { ok: false, code: "missing", reason: "missing license key" };
  }
  if (!Number.isSafeInteger(costUnits) || costUnits < 1) {
    return { ok: false, code: 'invalid', reason: 'invalid cost units' };
  }
  const key = licenseKey.trim();
  const lic = await getByKey(db, key);
  if (!lic) {
    return { ok: false, code: "invalid", reason: "invalid license key" };
  }
  const now = Date.now();
  const savedAnchor = lic.metadata.quota_anchor_ms;
  const anchor = typeof savedAnchor === 'number' && Number.isFinite(savedAnchor)
    ? savedAnchor : timestamp(lic.period_started_at);
  if (anchor === null || !Number.isFinite(new Date(anchor).getTime())) {
    return { ok: false, code: 'invalid', reason: 'invalid usage period anchor' };
  }
  const windowStart = monthlyWindowStart(anchor, now);
  // The anchor is immutable. SQL inspects the current row (not the earlier read)
  // for rollover, eligibility, effective tier and the last available quota unit.
  const reset = `(julianday(period_started_at)-2440587.5)*86400000 < ${windowStart}-0.5`;
  const used = `(CASE WHEN ${reset} THEN 0 ELSE period_calls END)`;
  const plan = effectivePlanSql(now);
  const limit = `(CASE (${plan}) ${Object.entries(PLAN_CALLS_PER_MONTH).map(([name,value])=>
    `WHEN '${name}' THEN ${value===-1?Number.MAX_SAFE_INTEGER:value}`).join(' ')} ELSE 0 END)`;
  const validMetadata = `CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END`;
  const charged = await db.prepare(`UPDATE licenses SET
      period_calls=${used}+?, plan=${plan},
      period_started_at=CASE WHEN ${reset} THEN ? ELSE period_started_at END,
      metadata=json_set(${validMetadata},'$.quota_anchor_ms',CASE
        WHEN json_type(${validMetadata},'$.quota_anchor_ms') IN ('integer','real')
        THEN json_extract(${validMetadata},'$.quota_anchor_ms') ELSE ? END),updated_at=?
    WHERE key=? AND ${validLicenseSql(now)} AND ${used}+?<=${limit}
    RETURNING plan,period_calls`)
    .bind(costUnits,new Date(windowStart).toISOString(),anchor,new Date(now).toISOString(),key,costUnits)
    .first<{ plan: Plan; period_calls: number }>();
  if (charged) return { ok: true, plan: charged.plan, period_calls: charged.period_calls };
  const current = await db.prepare(`SELECT ${validLicenseSql(now)} AS eligible FROM licenses WHERE key=?`)
    .bind(key).first<{ eligible: number }>();
  if (!current) return { ok: false, code: 'invalid', reason: 'invalid license key' };
  return current.eligible
    ? { ok: false, code: 'quota_exceeded', reason: 'monthly quota exceeded' }
    : { ok: false, code: 'inactive', reason: 'license inactive or subscription period ended' };
}

/**
 * Generate a fresh license key. 32 bytes of randomness, urlsafe-base64,
 * `kp_` prefix to match the Python issuer.
 */
export function issueLicenseKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  // Convert to URL-safe base64 without padding (matches Python's
  // secrets.token_urlsafe(32)).
  const b64 = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
  return `kp_${b64}`;
}
