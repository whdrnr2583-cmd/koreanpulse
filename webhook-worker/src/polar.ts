/**
 * Polar webhook handling. Polar follows the Standard Webhooks envelope
 * (https://www.standardwebhooks.com/) but diverges in two places that
 * Standard Webhooks reference clients (incl. the `standardwebhooks` npm
 * package) get wrong:
 *
 *   - HMAC key = the FULL secret as raw UTF-8 bytes (e.g. `polar_whs_…`).
 *     Do NOT strip the `polar_whs_` prefix and do NOT base64-decode the
 *     remainder. Verified empirically via $5 e2e payment in the
 *     token-meter sibling project (D-032).
 *   - The dedup / signed event id comes from the `webhook-id` HTTP header,
 *     not from any `id` field inside the JSON body.
 *
 * Flow per webhook:
 *   1. Verify signature with `webhook-id` / `webhook-timestamp` /
 *      `webhook-signature` headers. HMAC-SHA256 of `${id}.${timestamp}.${body}`
 *      with the raw-UTF-8 secret as key, base64-encode, prefix `v1,`. Polar
 *      may rotate, so the header contains space-separated `v1,<sig>` entries —
 *      match any.
 *   2. JSON parse — payload shape is `{ type, data }` (NOT `data.attributes`
 *      like Lemon Squeezy).
 *   3. Idempotency check via D1 `webhook_events.webhook_id` PK
 *      (webhook-id header is the dedup key).
 *   4. Dispatch on `type` (e.g. `subscription.created`, `subscription.active`).
 *   5. Same D1 `licenses` upsert as the LS path — Polar source is just a
 *      provider tag in metadata.
 */

import type { D1Database } from "@cloudflare/workers-types";
import type { Plan } from "./license";
import type { EmailEnv } from "./email";
import { applyPolarSubscription } from "./polar-billing";

export interface PolarEnv extends EmailEnv {
  DB: D1Database;
  POLAR_WEBHOOK_SECRET: string;
  POLAR_PRODUCT_SOLO?: string;
  POLAR_PRODUCT_ANALYST?: string;
  POLAR_PRODUCT_DESK?: string;
}

export interface HandlerResult {
  ok: boolean;
  action: string;
  license_key?: string;
  message?: string;
}

const ALLOWED_ROLES = new Set([
  "analyst", "rotator", "diaspora", "journalist", "developer", "other",
]);

function readProductMap(env: PolarEnv): Map<string, Plan> {
  const m = new Map<string, Plan>();
  const pairs: [string | undefined, Plan][] = [
    [env.POLAR_PRODUCT_SOLO, "solo"],
    [env.POLAR_PRODUCT_ANALYST, "analyst"],
    [env.POLAR_PRODUCT_DESK, "desk"],
  ];
  for (const [pid, plan] of pairs) {
    const trimmed = (pid ?? "").trim();
    if (trimmed) m.set(trimmed, plan);
  }
  return m;
}

// ── Signature verification (Standard Webhooks: v1,base64-HMAC-SHA256) ──────

export async function verifyPolarSignature(
  body: string,
  webhookId: string,
  webhookTimestamp: string,
  signatureHeader: string,
  secret: string,
): Promise<boolean> {
  if (!signatureHeader || !secret || !webhookId || !webhookTimestamp) {
    return false;
  }
  const keyBytes = decodePolarSecret(secret);
  if (!keyBytes) return false;

  const message = `${webhookId}.${webhookTimestamp}.${body}`;
  const expected = await hmacSha256Base64(keyBytes, message);

  // Header may carry several `v1,<sig>` entries separated by spaces (rotation).
  const provided = signatureHeader
    .split(" ")
    .map((s) => s.trim())
    .filter((s) => s.startsWith("v1,"))
    .map((s) => s.slice(3));

  for (const sig of provided) {
    if (constantTimeEq(sig, expected)) return true;
  }
  return false;
}

function decodePolarSecret(secret: string): Uint8Array | null {
  // Polar HMAC key is the full secret as raw UTF-8 — including the
  // `polar_whs_` prefix. The Standard Webhooks reference clients (incl. the
  // `standardwebhooks` npm package) base64-decode after stripping the
  // prefix; that fails against real Polar deliveries. Confirmed by $5 e2e
  // payment in token-meter (D-032). Do not "fix" by re-introducing strip
  // or decode without re-running an end-to-end real-payment test.
  const trimmed = secret.trim();
  if (!trimmed) return null;
  return new TextEncoder().encode(trimmed);
}

async function hmacSha256Base64(keyBytes: Uint8Array, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message),
  );
  const bytes = new Uint8Array(sig);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function constantTimeEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

// ── Field extractors ───────────────────────────────────────────────────────

function extractEmail(data: Record<string, unknown>): string {
  // Polar payloads stamp the customer/user object directly on data. Subscription
  // events carry `customer.email`; some events may carry `user.email` or a
  // top-level `customer_email`.
  const customer = (data.customer ?? {}) as Record<string, unknown>;
  const user = (data.user ?? {}) as Record<string, unknown>;
  const v = (customer.email
    ?? user.email
    ?? data.customer_email
    ?? data.email
    ?? "") as string;
  return String(v).trim().toLowerCase();
}

function extractProductId(data: Record<string, unknown>): string | undefined {
  if (data.product_id) return String(data.product_id);
  const product = (data.product ?? {}) as Record<string, unknown>;
  if (product && typeof product === "object" && "id" in product) {
    return String(product.id);
  }
  return undefined;
}

function extractSelfDescription(
  data: Record<string, unknown>,
): string | undefined {
  // Polar stashes checkout custom fields on `metadata` or `custom_field_data`.
  const candidates: unknown[] = [];

  const meta = (data.metadata ?? {}) as Record<string, unknown>;
  if (meta && typeof meta === "object") candidates.push(meta.role);

  const cfd = (data.custom_field_data ?? {}) as Record<string, unknown>;
  if (cfd && typeof cfd === "object") candidates.push(cfd.role);

  for (const c of candidates) {
    if (!c) continue;
    const s = String(c).trim().toLowerCase();
    if (!s) continue;
    return ALLOWED_ROLES.has(s) ? s : "other";
  }
  return undefined;
}

// ── Event dispatch ─────────────────────────────────────────────────────────

export async function handlePolarEvent(
  env: PolarEnv, payload: unknown, webhookId: string,
): Promise<HandlerResult> {
  if (!payload || typeof payload !== "object") return { ok: false, action: "error", message: "invalid event" };
  const event = payload as { type?: unknown; timestamp?: unknown; data?: unknown };
  const data = event.data && typeof event.data === "object" ? event.data as Record<string, unknown> : {};
  return applyPolarSubscription(env, { type: String(event.type ?? ""), timestamp: event.timestamp, data }, webhookId, {
    email: extractEmail(data), plan: readProductMap(env).get(extractProductId(data) ?? ""),
    role: extractSelfDescription(data),
  });
}
