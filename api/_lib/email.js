// api/_lib/email.js
// Transactional email transport for Mizān alerts (the daily digest). Provider-pluggable and
// GATED on EMAIL_API_KEY — with no key it is a safe no-op, exactly like the mock data adapters,
// so the poll cron keeps working whether or not email is configured. It NEVER throws: callers
// get a plain { sent, skipped?, error? } result and the cron is never failed by a mail hiccup.
//
// Env:
//   EMAIL_API_KEY     provider API key (unset -> email disabled, no-op)
//   ALERT_EMAIL_TO    recipient(s), comma-separated (e.g. your inbox that the assistant reads)
//   ALERT_EMAIL_FROM  verified sender, e.g. "Mizān <alerts@your-domain>"
//   EMAIL_PROVIDER    "resend" (default). Any provider whose API matches the Resend shape works.
//   EMAIL_API_BASE    override the API base (defaults to the provider's; e.g. a proxy)
//
// Default provider is Resend (single POST, JSON body) — the least-setup transactional sender.
// To use another provider, point EMAIL_API_BASE at a compatible endpoint or add a branch below.

const DEFAULT_BASE = { resend: "https://api.resend.com" };
const DEFAULT_FROM = "Mizān Alerts <onboarding@resend.dev>"; // works for Resend test sends; set ALERT_EMAIL_FROM for production

const env = (k) => (process.env[k] && String(process.env[k]).trim()) || "";

export function recipients() {
  return env("ALERT_EMAIL_TO")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// True only when a send could actually go out (key + at least one recipient).
export function emailConfigured() {
  return !!env("EMAIL_API_KEY") && recipients().length > 0;
}

// A status-safe view (no secrets) for /api/status.
export function emailStatus() {
  return {
    provider: env("EMAIL_PROVIDER") || "resend",
    hasKey: !!env("EMAIL_API_KEY"),
    recipients: recipients().length, // count only — never the addresses
    from: !!env("ALERT_EMAIL_FROM"),
    ready: emailConfigured(),
  };
}

/**
 * Send one email. Never throws.
 * @returns { sent:boolean, id?:string, status?:number, skipped?:string, error?:string, recipients?:number }
 */
export async function sendEmail({ to, subject, text, html } = {}) {
  const key = env("EMAIL_API_KEY");
  const toList = (Array.isArray(to) && to.length ? to : recipients());
  if (!key) return { sent: false, skipped: "no_email_key" };
  if (!toList.length) return { sent: false, skipped: "no_recipient" };
  if (!subject || (!text && !html)) return { sent: false, skipped: "empty_message" };

  const provider = env("EMAIL_PROVIDER") || "resend";
  const base = env("EMAIL_API_BASE") || DEFAULT_BASE[provider] || DEFAULT_BASE.resend;
  const from = env("ALERT_EMAIL_FROM") || DEFAULT_FROM;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const resp = await fetch(`${base}/emails`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: toList, subject, html: html || undefined, text: text || undefined }),
      signal: ctrl.signal,
    });
    const ok = resp.ok;
    let id;
    try {
      const j = await resp.json();
      id = j && (j.id || j.messageId || (j.data && j.data.id));
      if (!ok) return { sent: false, status: resp.status, error: String((j && (j.message || j.error)) || "send_failed").slice(0, 200), recipients: toList.length };
    } catch {
      if (!ok) return { sent: false, status: resp.status, error: "send_failed", recipients: toList.length };
    }
    return { sent: true, id: id || null, status: resp.status, recipients: toList.length };
  } catch (e) {
    return { sent: false, error: String((e && e.message) || e).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}
