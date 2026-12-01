/**
 * License-key delivery email — sent on subscription.created (Polar).
 *
 * Provider: Resend (https://resend.com). Single REST POST, no SDK.
 *
 * Behaviour when RESEND_API_KEY or RESEND_FROM is unset:
 *   - Silently skip (no throw, log a warning to console).
 *   - License row is still upserted in D1 — operator can deliver the key
 *     manually from the dashboard until the secret lands.
 *   - This keeps webhook idempotency clean (Polar retries see the same
 *     license_key whether or not the email went out).
 */

export interface EmailEnv {
  RESEND_API_KEY?: string;
  RESEND_FROM?: string;     // e.g. "Koreanpulse <license@koreanpulse.dev>"
  RESEND_REPLY_TO?: string; // e.g. "support@koreanpulse.dev"
}

export interface LicenseEmailPayload {
  delivery_id?: string;
  to: string;
  license_key: string;
  // Active tiers are solo / analyst / desk. Deprecated aliases (free /
  // starter / indie / pro / enterprise) shouldn't reach this email path
  // — Polar only issues solo/analyst/desk — but we accept the wider
  // string to stay aligned with the upstream Plan type without forcing
  // a type assertion at every call site.
  plan: string;
  is_lifetime?: boolean;
}

const PLAN_PRICE: Record<string, string> = {
  solo: "$29/mo",
  analyst: "$79/mo",
  desk: "$249/mo",
};

const PLAN_QUOTA: Record<string, string> = {
  solo: "2,000 queries/mo",
  analyst: "15,000 queries/mo",
  desk: "100,000 queries/mo",
};

function buildBody(p: LicenseEmailPayload): string {
  const planLabel = p.is_lifetime
    ? `${p.plan} (Lifetime — Design Partner)`
    : `${p.plan} (${PLAN_PRICE[p.plan] ?? "—"})`;
  const quota = PLAN_QUOTA[p.plan] ?? "see /pricing";

  return `Hi,

Thanks for subscribing to Koreanpulse — Korean industry intelligence MCP
for foreign fund analysts.

Your license key (${planLabel}):

    ${p.license_key}

Keep this key private. It identifies your license for the two paid MCP tools:

  • monitor_activist_investors — Korean activist filer match
    (KCGI, Align Partners, Truston, Anda, Cha, VIP, Life, Platform,
    ValueAct, Elliott)

  • monitor_foreign_holders — global allowlist
    (BlackRock, Vanguard, Norges, GIC, Temasek, State Street, Fidelity,
    Capital Group, T. Rowe Price, Wellington, Goldman, JPMorgan,
    Morgan Stanley, Citadel, Millennium, Bridgewater + others)

The 5 free tools (track_korean_filings, lookup_corp_code,
resolve_stock_code, search_korean_industry_news, koreanpulse_about)
keep working without a key.

──── How to use the key ────

Hosted access is currently paused, including hosted translation cache.
The default local installation does not activate these paid tools with
this key. Contact support about access or an existing subscription;
this email does not announce a restart.

Local installation for the free tools (your own API keys)

   pip install koreanpulse, then add to claude_desktop_config.json:

     "koreanpulse": {
       "command": "koreanpulse",
       "env": {
         "KOREANPULSE_CACHE_MODE": "local",
         "DART_API_KEY":   "<your DART API key>",
         "OPENAI_API_KEY": "<your OpenAI API key, only if KOREANPULSE_CACHE_MODE=local>"
       }
     }

──── Quota ────

  ${planLabel}:  ${quota}

──── Availability ────

Watchlist polling and hosted access are paused. This license email does
not enable polling, alert dispatch or additional seats. Queries are the
runtime-enforced limit; other published limits do not imply those
features are currently available.

──── Disclaimer ────

Koreanpulse is a read-only data layer. Not investment advice. Korea
Capital Markets Act §101 self-classified. See:
  https://koreanpulse.dev/terms
  https://koreanpulse.dev/privacy

Reply to this email if you need help.

— Koreanpulse
  https://koreanpulse.dev
`;
}

export async function sendLicenseEmail(
  env: EmailEnv,
  payload: LicenseEmailPayload,
): Promise<{ ok: boolean; skipped?: boolean; error?: string; id?: string }> {
  const apiKey = (env.RESEND_API_KEY ?? "").trim();
  const from = (env.RESEND_FROM ?? "").trim();
  if (!apiKey || !from) {
    console.warn(
      '[email] delivery not configured',
    );
    return { ok: false, skipped: true };
  }
  if (!payload.to || !payload.to.includes("@")) {
    console.warn('[email] invalid recipient');
    return { ok: false, skipped: true, error: "invalid recipient" };
  }

  const body = buildBody(payload);
  const subject = `Welcome to Koreanpulse — your ${payload.plan} license key`;
  const replyTo = (env.RESEND_REPLY_TO ?? "").trim();

  const resendBody: Record<string, unknown> = {
    from,
    to: [payload.to],
    subject,
    text: body,
  };
  if (replyTo) {
    resendBody.reply_to = replyTo;
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(payload.delivery_id ? { 'Idempotency-Key': payload.delivery_id } : {}),
      },
      body: JSON.stringify(resendBody),
    });
    if (!res.ok) {
      console.warn(
        `[email] Resend POST failed: ${res.status}`,
      );
      return { ok: false, error: `${res.status} ${res.statusText}` };
    }
    const json = (await res.json().catch(() => ({}))) as { id?: string };
    console.log(
      '[email] license email sent',
    );
    return { ok: true, id: json.id };
  } catch {
    console.warn('[email] delivery request failed');
    return { ok: false, error: 'delivery_request_failed' };
  }
}
