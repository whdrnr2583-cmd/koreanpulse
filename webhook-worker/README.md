# koreanpulse-webhook

## Billing release 2026-10-19

Node 22 billing tests cover atomic write failure/retry, duplicate/concurrent
events, cancellation deadlines, late events, multiple subscriptions, lifetime
rights, email retries and the retired endpoint. Run `npm run typecheck` and
`npm test` before deploy. Existing DBs apply only
`migrations/0004_billing_lifecycle.sql` after recording a D1 Time Travel bookmark;
keep the current Worker version for rollback. Use Wrangler 4 and `--keep-vars`.

Subscription IDs have separate state even when a customer shares one license
key. The active grant is the aggregate of valid subscriptions; quota counters
and lifetime rights are preserved. Ordinary recurring subscriptions retain the
active/revoked event contract. Scheduled cancellation, trial, explicit end and
already-paid arrears deadlines are enforced. Legacy unknown dates are preserved
until an authoritative event or provider reconciliation supplies them.

The durable email outbox retries every 15 minutes, leases each attempt and uses
a stable Resend idempotency key. A crash lasting beyond Resend's 24-hour
idempotency window after successful send but before recording success can still
require operator review. Migration does not replay historical events/emails.
The paused hosted MCP/cache service and internal watchlist flag are unchanged.

Rollback restores the prior Worker version and removes the new mail cron while
preserving additive tables and current payment data.

Cloudflare Worker that handles **Polar** billing webhooks and license
validation, backed by Cloudflare D1 (SQLite). Polar is our sole billing
provider, active since 2026-05-06. The Lemon Squeezy store application
was declined the same day and LS is **not in use**. Its unused TypeScript
handler and write helpers were removed locally on 2026-10-21; Git history
retains the implementation. This cleanup has not been deployed.
LS webhook/variant secrets were still present during the 2026-10-19 deployment
check. The retired endpoint now returns **410** before parsing or processing
events, even while those historical secret slots remain. No secret values were
read, copied or deleted during this release.
Replaces the older Lightsail FastAPI deployment.

## Why this exists

The Python `koreanpulse-webhook` (FastAPI on Lightsail + Postgres) was
fine but added an entire AWS box and a Postgres install to the operator's
plate. The simplification path is to fold all three workers + D1 onto
Cloudflare, free tier, single dashboard.

```
Lightsail FastAPI + Postgres   →   Cloudflare Worker + D1
~$5/mo + ops                   →   $0 + zero ops
SSH + systemd + Caddy          →   `wrangler deploy`
```

## What it does

```
POST /webhook/polar                     ← active provider
  Standard Webhooks signature verify
    (POLAR_WEBHOOK_SECRET, headers webhook-id / -timestamp / -signature)
  → JSON parse
  → idempotency check (D1 webhook_events PK on webhook-id)
  → dispatch on type
       subscription.created / .active / .updated / .canceled / .revoked
  → resolve product_id → plan via POLAR_PRODUCT_SOLO/_ANALYST/_DESK
  → upsert D1 licenses (metadata.provider = "polar")
  → email license key via Resend on subscription.created
  → audit row in webhook_events
  → 200 (always, unless infra error)

POST /webhook/lemonsqueezy              ← not in use; LS rejected 2026-05-06
  → 410 before signature checks, JSON parsing or DB writes
  Historical secret slots do not reactivate this route.

POST /v1/validate
  HMAC verify (KOREANPULSE_CACHE_SHARED_SECRET, shared with cache-worker)
  → JSON parse
  → D1 SELECT licenses WHERE key = ?
  → check active + monthly quota
  → atomic UPDATE period_calls + 1
  → 200 with { ok, plan, period_calls }

GET /health
  → { "status": "ok" }
```

## Free-tier budget

| Service | Daily usage | Free limit | Headroom |
|---|---|---|---|
| Workers requests | ~100 (Polar webhook on each sale + validate every 60s/license) | 100K/day | 1000× |
| D1 reads | ~50 (per validate hit on first) | 5M/day | 100K× |
| D1 writes | ~5 (Polar event + license issue) | 100K/day | 20K× |

Several orders of magnitude headroom even at $5K MRR scale.

## Local dev

```bash
cd webhook-worker
npm install

# 1. Create the D1 database (one-time, both local and remote envs)
npx wrangler d1 create koreanpulse_db
# Paste the returned database_id into wrangler.toml.

# 2. Apply schema
npm run migrate:local      # local SQLite for `npm run dev`
npm run migrate:prod       # remote D1 for production

# 3. Set secrets — Polar is the active provider (2026-05-06+)
npx wrangler secret put POLAR_WEBHOOK_SECRET            # `polar_whs_…` from the Polar webhook page
npx wrangler secret put POLAR_API_TOKEN                 # `polar_oat_…` (subscriptions:read scope)
npx wrangler secret put POLAR_PRODUCT_SOLO              # UUID of Cloud Solo product
npx wrangler secret put POLAR_PRODUCT_ANALYST           # UUID of Cloud Analyst product
npx wrangler secret put POLAR_PRODUCT_DESK              # UUID of Cloud Desk product
npx wrangler secret put RESEND_API_KEY                  # for license-key email on subscription.created
npx wrangler secret put KOREANPULSE_CACHE_SHARED_SECRET # same value cache-worker uses

# Lemon Squeezy — not in use. Their store application was declined
# 2026-05-06 and Polar is our sole billing provider. Do NOT set any
# LEMONSQUEEZY_* secret in production. The slots below are documented
# only because the handler code is still in the repo as a historical
# implementation reference; setting them would attempt to dispatch
# licenses against a provider with no current MoR relationship.
#   npx wrangler secret put LEMONSQUEEZY_WEBHOOK_SECRET
#   npx wrangler secret put LEMONSQUEEZY_VARIANT_SOLO         # Cloud Solo $29/mo
#   npx wrangler secret put LEMONSQUEEZY_VARIANT_ANALYST      # Cloud Analyst $79/mo
#   npx wrangler secret put LEMONSQUEEZY_VARIANT_DESK         # Cloud Desk $249/mo
#   npx wrangler secret put LEMONSQUEEZY_VARIANT_LIFETIME     # Design Partner $299
# Deprecated/legacy slots (only kept so a pre-2026-05-05 storefront
# would not 500): LEMONSQUEEZY_VARIANT_PRO / _STARTER / _INDIE / _ENTERPRISE.

# 4. Run locally
npm run dev      # http://localhost:8787

# 5. Smoke test
curl http://localhost:8787/health
# → {"status":"ok"}
```

## Deploy

```bash
npm run deploy
```

In Polar dashboard:
1. Settings → Webhooks → Add endpoint
2. URL: `https://api.koreanpulse.dev/webhook/polar`
   (or `https://koreanpulse-webhook.<account>.workers.dev/webhook/polar`
   if no custom domain yet)
3. Events: `subscription.created` / `subscription.active` /
   `subscription.updated` / `subscription.canceled` / `subscription.revoked`
4. Signing secret: copy into `POLAR_WEBHOOK_SECRET` via `wrangler secret put`
5. Product UUIDs (Solo / Analyst / Desk): copy into
   `POLAR_PRODUCT_SOLO` / `POLAR_PRODUCT_ANALYST` / `POLAR_PRODUCT_DESK`

The Lemon Squeezy dashboard configuration is **not** part of the deploy
path. LS is not in use (store application declined 2026-05-06) and we
do not plan to re-apply.

## Custom domain

Cloudflare dashboard → Workers → koreanpulse-webhook → Triggers → Custom Domain
- `api.koreanpulse.dev` → koreanpulse-webhook

## Querying D1 (ops debugging)

```bash
# How many active licenses?
npx wrangler d1 execute koreanpulse_db --remote \
  --command "SELECT COUNT(*) FROM licenses WHERE active = 1"

# Per-plan / per-active breakdown
npx wrangler d1 execute koreanpulse_db --remote --json \
  --command "SELECT plan, active, COUNT(*) AS cnt
             FROM licenses
             GROUP BY plan, active
             ORDER BY cnt DESC"

# Audience composition (the BETA.md decision-matrix query)
npx wrangler d1 execute koreanpulse_db --remote --json \
  --command "SELECT json_extract(metadata, '$.self_description') AS role,
                    COUNT(*) AS n
             FROM licenses
             GROUP BY role
             ORDER BY n DESC"

# Provider attribution (Polar vs the dormant LS path)
npx wrangler d1 execute koreanpulse_db --remote --json \
  --command "SELECT json_extract(metadata, '$.provider') AS provider,
                    COUNT(*) AS n
             FROM licenses
             GROUP BY provider"

# Recent webhook events
npx wrangler d1 execute koreanpulse_db --remote \
  --command "SELECT webhook_id, event_name, action, received_at
             FROM webhook_events
             ORDER BY received_at DESC
             LIMIT 20"
```

## Schema

- `migrations/0001_licenses.sql` — initial schema.
- `migrations/0002_pricing_v2.sql` — extends the `plan` CHECK constraint to
  permit `solo` / `analyst` / `desk` alongside the deprecated
  `free` / `starter` / `indie` / `pro` / `enterprise` strings.

Both files run via `npm run migrate:prod`.

Two tables:
- `licenses` — one row per issued license. Carries `metadata.provider`
  (`"polar"` or, historically, `"lemonsqueezy"`) so source attribution
  is per-row. Denormalised `is_lifetime` + `deal_seq` columns to keep
  lifetime accounting fast.
- `webhook_events` — idempotency log. PK on `webhook_id` makes duplicate
  inserts fail with UNIQUE constraint, which the handler treats as
  "already processed."

## Pricing v2 (2026-05-05)

Production exercises three Polar products: Cloud Solo $29/mo, Cloud
Analyst $79/mo, Cloud Desk $249/mo. The plan CHECK constraint still
allows deprecated values (`free` / `starter` / `indie` / `pro` /
`enterprise`) so any pre-pricing-v2 license row continues to resolve.
New purchases go to `solo` / `analyst` / `desk`.

The Lemon Squeezy variant slots (`LEMONSQUEEZY_VARIANT_SOLO/_ANALYST/_DESK/_LIFETIME`
plus the deprecated `_PRO` / `_STARTER` / `_INDIE` / `_ENTERPRISE`)
remain wired in code only as a historical implementation reference. LS
is not in use (store application declined 2026-05-06) and the slots
are intentionally **unset in production**; any LS webhook delivery
resolves to "unknown plan" → no-op.

## Today vs Q3 2026

Today the worker enforces only `period_calls` against
`PLAN_CALLS_PER_MONTH`. The other tier dimensions (`watchlists`,
`alert_channels`, `seats`, `retention_days`) are configured in
`PLAN_LIMITS` but **not yet enforced at runtime** — they ship with the
watchlist polling loop and alert dispatch in Q3 2026.

## Migration from the old Lightsail webhook

If you have existing licenses in Postgres:

```bash
# 1. Dump from Postgres
psql $DATABASE_URL -c "\COPY (SELECT key, plan, customer_email, active,
                              created_at, period_calls, period_started_at,
                              metadata::text FROM licenses) TO 'licenses.csv' CSV HEADER"

# 2. Convert metadata JSONB → TEXT (already text in CSV) and import to D1
# Use a small script or hand-edit if <100 rows.
```

For v0 (no production traffic yet), this is a non-issue — start fresh on D1.

## Security model

- Polar webhook: Standard Webhooks signature, HMAC-SHA256 over
  `webhook-id.webhook-timestamp.body`, constant-time compare.
- LS webhook (not in use): HMAC-SHA256 (constant-time compare) — same
  guarantee, retained only as a historical implementation reference.
- Both endpoints reject on signature mismatch.
- Secrets via `wrangler secret put` — never in `wrangler.toml`.
- License keys are 32 random bytes (urlsafe-base64), `kp_` prefix.
- License key never logged in full (Worker `console.warn` follows the
  Python convention of `key.slice(0,8)+"…"`).
- D1 auto-encrypted at rest by Cloudflare.
- Idempotency log retains webhook IDs indefinitely (no PII inside —
  only the provider event identifier).

## Legal posture

License store contains email addresses (PII). Cloudflare D1 is
GDPR-compliant storage. **Polar Software Inc. is the sole Merchant of
Record** — they collect and remit VAT / sales tax / GST and handle KYC,
refunds, and chargebacks for all sales. We have no MoR relationship
with Lemon Squeezy (their store application was declined 2026-05-06).
# 2026-10-19 후속 결제 배포 계약

구독 상태가 먼저 존재해도 실제 라이선스가 최초 발급될 때 안내 outbox를 같은 트랜잭션에 등록한다. 기존 이관 권한은 재발송하지 않는다. 여러 유효 구독은 Desk → Analyst → Solo 순으로 권한을 합성하며, 만료 시각이 지나면 검증 요청에서도 유효 요금제를 다시 계산한다. lifetime 권한은 기존 요금제를 유지한다.

Cloud 월 한도는 **라이선스의 최초 사용량 기준 시각을 UTC로 고정한 월 주기**다. 신규 구독은 공급자의 current_period_start가 있으면 이를 최초 기준으로 쓰고, 없으면 최초 발급 시각을 쓴다. 기존 라이선스는 기존 period_started_at을 보존해 사용하며, 첫 검증에서 원래 기준을 metadata.quota_anchor_ms에 보존한다. 짧은 달은 말일에 갱신하고 다음 달에는 원래 날짜로 돌아간다(1월31일→2월28/29일→3월31일). lifetime도 같은 월 한도 주기를 사용한다.

월 갱신은 **현재 유효한 이용 권한**이 있을 때 검증·차감과 함께 원자적으로 처리한다. 중복 웹훅·갱신 알림·요금제 변경·추가 구독 구매가 사용량 기준일이나 기존 카운터를 초기화하지 않는다. 따라서 cycled/order.paid 알림을 단순 카운터 초기화 신호로 사용하지 않는다. 이 월 한도 계약은 공급자의 청구 성공·지급·입금 장부와 별개이며, 기존 이벤트 기반 활성/철회 및 명시적 access_end 정책을 바꾸지 않는다. 별도 공급자 월 갱신 웹훅이 누락돼도 유효 고객의 월 한도가 영구 소진 상태로 남지 않는다.

한도·유효 권한·현재 요금제·카운터 증가는 하나의 조건부 UPDATE/RETURNING으로 처리한다. 메일은 lease_until/attempts/delivery_id로 공정하게 선택하며 실패 시1분부터 최대1시간까지 backoff한다. 고정 idempotency key와 영속 sent 상태를 유지하고, 대상 선택 후 임대 시에도 권한을 재확인한다.

기존 라이선스·호출 수를 일괄 초기화하거나 DB 스키마를 변경하지 않는 배포다. 폐기 LS 경로410과 hosted MCP/cache 정지는 유지한다. 재현·경쟁·월말·실제 workerd/D1 결과는 `../../_workspace/release-followup-20261019/`와 최종 배포 보고서를 따른다.
## Recipient changes and availability (2026-10-19)

License mail selection and atomic claiming require a current eligible grant
with the same email, ignoring case and surrounding spaces. A changed recipient
remains pending for reconciliation; do not retarget the existing idempotent
delivery. `ops/billing-health.sql` reports aggregate pending/mismatch counts
without keys or email addresses, and does not reconcile payments or payouts.

The onboarding mail now states that hosted access, translation cache and
watchlist polling are paused. Default local installation covers free tools
with the user's API keys; a Cloud license key alone does not wire a local paid
license backend. No hosted restart or checkout reopening is implied.
