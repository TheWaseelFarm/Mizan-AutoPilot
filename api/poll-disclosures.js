// GET /api/poll-disclosures?secret=CRON_SECRET
// Triggered by cron-job.org (e.g. every 5 min). Ingest -> screen -> classify -> store.
// De-dupes on a unique key so re-runs are idempotent.
//
// DAILY EMAIL DIGEST (the Telegram replacement): add &digest=1 to ALSO compile and email the
// day's disclosures as one comprehensive "read" (an email assistant / your inbox consumes it).
// Point ONE cron-job.org entry a day at ...&digest=1 — the frequent poll entries omit the flag
// and never email. The digest reads STORED data + the price cache, so it still sends even when
// the live source is rate-limited. Optional: &hours=24 (window, 1–168), &force=1 (bypass the
// one-per-UTC-day guard). Email is OFF unless EMAIL_API_KEY + ALERT_EMAIL_TO are set.
import { supabase } from "./_lib/supabase.js";
import { classifyAAOIFI } from "./_lib/aaoifi.js";
 import { fetchNewDisclosures } from "./_lib/sources/fmp.js";  // -> ./sources/quiver.js later
// Cache-aware screener. Uses Zoya when SCREENING_API_KEY is set, else the mock adapter —
// the app keeps working without a key.
import { screenCached } from "./_lib/screening/index.js";
import { notificationRowsFor } from "./_lib/notify.js";
import { dualAnchor } from "./_lib/performance.js";
import { buildDigest, renderDigest } from "./_lib/digest.js";
import { sendEmail, emailConfigured } from "./_lib/email.js";

// On a newly-inserted disclosure, write one in-app notification per follower of the portfolio.
// Best-effort: any failure (tables absent, etc.) returns 0 and never blocks ingestion.
async function notifyFollowers(db, disclosure) {
  try {
    const { data: fol, error } = await db.from("follows").select("user_id").eq("portfolio", disclosure.actor);
    if (error || !fol || !fol.length) return 0;
    const rows = notificationRowsFor(disclosure, fol.map((f) => f.user_id));
    if (!rows.length) return 0;
    const { error: nErr } = await db
      .from("notifications")
      .upsert(rows, { onConflict: "user_id,disclosure_id", ignoreDuplicates: true });
    return nErr ? 0 : rows.length;
  } catch {
    return 0;
  }
}

function dedupeKey(r) {
  return [r.source, r.actor, r.ticker, r.transactionDate, r.side].join("|");
}
function toRow(r) {
  return {
    dedupe_key: dedupeKey(r),
    actor: r.actor, kind: r.kind, initials: r.initials, source: r.source, side: r.side,
    ticker: r.ticker, company: r.company, sector: r.sector,
    amount: r.amount, amount_mid: r.amountMid,
    shares: r.shares, shares_label: r.sharesLabel,
    transaction_date: r.transactionDate, filing_date: r.filingDate,
    purchase_price: r.purchasePrice, fallback_price: r.fallbackPrice,
    business: r.business, business_status: r.businessStatus,
    impure_pct: r.impurePct, debt_ratio: r.debtRatio,
    reasoning: r.reasoning, purification: r.purification,
    label: r.label, alert: r.alert, confidence: r.confidence
  };
}

// --- daily digest -----------------------------------------------------------------------------
// Map a stored row to the digest record shape and recompute the verdict (engine = source of
// truth; the stored `label` is only a cache). `screened` mirrors api/feed.js.
function toDigestRec(row) {
  const rec = {
    actor: row.actor, kind: row.kind, side: row.side, ticker: row.ticker,
    company: row.company, sector: row.sector,
    amount: row.amount, amountMid: row.amount_mid,
    transactionDate: row.transaction_date, filingDate: row.filing_date,
    impurePct: Number(row.impure_pct), debtPct: Number(row.debt_ratio),
    cashPct: row.cash_pct == null ? 0 : Number(row.cash_pct),
    businessStatus: row.business_status, reasoning: row.reasoning,
  };
  rec.screened = typeof row.screened === "boolean" ? row.screened : !/^No screening data/i.test(row.reasoning || "");
  rec.label = classifyAAOIFI(rec);
  return rec;
}

// Attach dual-anchor performance from the cached prices (best-effort; missing -> "pending").
async function attachPerformance(db, recs) {
  try {
    const tickers = [...new Set(recs.map((r) => r.ticker).filter(Boolean))];
    if (!tickers.length) return;
    const { data, error } = await db.from("prices").select("ticker,quote,history").in("ticker", tickers);
    if (error) return;
    const byTicker = new Map((data || []).map((p) => [p.ticker, { quote: p.quote == null ? null : Number(p.quote), history: p.history || [] }]));
    for (const r of recs) {
      r.performance = dualAnchor(byTicker.get(r.ticker), { transactionDate: r.transactionDate, filingDate: r.filingDate });
    }
  } catch {
    /* leave performance null -> "pending" */
  }
}

// Compile the last `hours` of ingested disclosures into one email. Idempotent per UTC day
// (guarded by digest_log; tolerant of that table being absent). Never throws.
async function runDailyDigest(db, { hours, force }) {
  if (!emailConfigured()) return { sent: false, skipped: "email_not_configured" };
  const today = new Date().toISOString().slice(0, 10);

  if (!force) {
    try {
      const { data } = await db.from("digest_log").select("sent_date").eq("sent_date", today).limit(1);
      if (data && data.length) return { sent: false, skipped: "already_sent_today" };
    } catch { /* table absent -> no guard, carry on */ }
  }

  // Window by created_at (reliable timestamptz = when Mizān learned of it), not the free-text
  // filing_date. This is exactly "what landed in the last N hours".
  const sinceIso = new Date(Date.now() - hours * 3600 * 1000).toISOString();
  const { data: rows, error } = await db
    .from("disclosures").select("*")
    .gte("created_at", sinceIso)
    .order("created_at", { ascending: false })
    .limit(300);
  if (error) return { sent: false, error: String(error.message || error).slice(0, 200) };

  const recs = (rows || []).map(toDigestRec);
  const screened = recs.filter((r) => r.screened !== false && r.label && r.label !== "unscreened");
  await attachPerformance(db, screened); // same object refs as in `recs`

  const model = buildDigest(recs, { date: today, windowHours: hours });
  const { subject, text, html } = renderDigest(model);
  const r = await sendEmail({ subject, text, html });

  if (r.sent) {
    try {
      await db.from("digest_log").insert({ sent_date: today, recipients: r.recipients || null, subject, provider_id: r.id || null, ok: true });
    } catch { /* logging is best-effort */ }
  }
  return { sent: r.sent, skipped: r.skipped, error: r.error, recipients: r.recipients, subject, empty: model.empty, counts: model.counts };
}

export default async function handler(req, res) {
  const secret = req.query.secret || req.headers["x-cron-secret"];
  if (secret !== process.env.CRON_SECRET) return res.status(401).json({ error: "Unauthorized" });

  const wantDigest = /^(1|true|yes)$/i.test(String(req.query.digest || ""));
  const digestHours = Math.min(168, Math.max(1, parseInt(req.query.hours, 10) || 24));
  const force = /^(1|true|yes)$/i.test(String(req.query.force || ""));
  const db = supabase();
  const out = { ok: true };

  // ---- Ingest (best-effort). A source failure must NOT 500 (cron-job.org disables a job after
  // repeated non-2xx) and must NOT skip the digest — report it in the body and carry on. ----
  try {
    let incoming = null;
    try {
      incoming = await fetchNewDisclosures();
    } catch (e) {
      const rateLimited = /429|limit reach|rate limit|too many/i.test(e.message || "");
      out.ok = false;
      out.checked = 0;
      out.inserted = 0;
      out.skipped = rateLimited ? "source_rate_limited" : "source_error";
      out.detail = String(e.message || e).slice(0, 200);
    }

    if (incoming) {
      let inserted = 0, notified = 0;
      for (const d of incoming) {
        const s = await screenCached(db, d.ticker); // raw screening inputs (cached, 30-day)
        const rec = { ...d, ...s };
        rec.label = classifyAAOIFI(rec);             // AAOIFI verdict

        const { data, error } = await db
          .from("disclosures")
          .upsert(toRow(rec), { onConflict: "dedupe_key", ignoreDuplicates: true })
          .select("id");
        if (!error && data && data.length) {
          inserted++;
          notified += await notifyFollowers(db, { ...rec, id: data[0].id });
        }
      }
      out.checked = incoming.length;
      out.inserted = inserted;
      out.notified = notified;
    }
  } catch (e) {
    out.ok = false;
    out.error = String(e.message || e).slice(0, 200);
  }

  // ---- Daily digest (only when asked). Reads stored data + the price cache, so it is
  // independent of the poll outcome above. Never fails the response. ----
  if (wantDigest) {
    out.digest = await runDailyDigest(db, { hours: digestHours, force }).catch((e) => ({
      sent: false,
      error: String((e && e.message) || e).slice(0, 200),
    }));
  }

  return res.status(200).json(out);
}
