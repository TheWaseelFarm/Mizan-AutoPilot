// api/_lib/digest.js
// Builds the Mizān DAILY EMAIL DIGEST — the comprehensive "read" an email assistant
// (or a human) consumes once a day in place of the Telegram feed.
//
// Pure module: NO I/O. It takes already-enriched disclosure records (verdict recomputed by
// aaoifi.js, dual-anchor performance already attached) and returns { model, subject, text,
// html }. The poll loop does the DB/price reads and the send; this file only shapes + renders,
// so it is fully unit-testable (see test/digest.test.js).
//
// Product rules honoured here:
//  - Every number carries its context (amount + dates + filing lag; return + its anchor).
//    Missing data renders "—" / "pending" — NEVER a fabricated figure.
//  - AAOIFI 30/30/5 is the only screen; the verdict word + the three ratios are shown so the
//    reader can see WHY. Performance is kept neutral (no verdict colour) — it is evidence
//    delayed by filing lag, never a recommendation.
//  - Grammar agrees with count ("1 disclosure" / "2 disclosures").

import { AAOIFI } from "./aaoifi.js";

const VERDICT_WORD = { clean: "Permissible", purify: "Purify-at-sale", fail: "Not permissible", unscreened: "Unscreened" };
// Verdict hues are RESERVED for the verdict (teal / amber / coral families). Performance never
// uses them. These are email-safe approximations of the app's --mz-*compliant* tokens.
const VERDICT_HUE = { clean: "#0f766e", purify: "#b45309", fail: "#be123c", unscreened: "#6b7280" };

// ---- formatting helpers (truthful: return null when there is nothing real to show) ----
export function money(n) {
  if (n == null || !isFinite(Number(n))) return null;
  const v = Number(n), a = Math.abs(v);
  if (a >= 1e9) return `$${(v / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `$${Math.round(v / 1e3)}K`;
  return `$${Math.round(v)}`;
}
export function pctArrow(n) {
  if (n == null || !isFinite(Number(n))) return null;
  const v = Number(n);
  return `${v >= 0 ? "▲" : "▼"}${Math.abs(v).toFixed(1)}%`;
}
export function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many || one + "s"}`;
}
function num(x) {
  const n = Number(x);
  return isFinite(n) ? n : null;
}
function ratioStr(n) {
  const v = num(n);
  return v == null ? "—" : `${+v.toFixed(v < 10 ? 1 : 0)}%`;
}

// Normalise a record (camelCase from the poll path, or snake_case straight from the DB).
function norm(r = {}) {
  return {
    actor: r.actor || "A disclosed portfolio",
    kind: r.kind || "",
    side: String(r.side || "").toUpperCase() === "SELL" ? "SELL" : "BUY",
    ticker: r.ticker || "",
    company: r.company || "",
    sector: r.sector || "",
    amountMid: num(r.amountMid ?? r.amount_mid),
    amountText: r.amount || null,
    transactionDate: r.transactionDate || r.transaction_date || null,
    filingDate: r.filingDate || r.filing_date || null,
    label: r.label || "unscreened",
    impurePct: num(r.impurePct ?? r.impure_pct),
    debtPct: num(r.debtPct ?? r.debt_pct ?? r.debtRatio ?? r.debt_ratio),
    cashPct: num(r.cashPct ?? r.cash_pct),
    reasoning: r.reasoning || "",
    performance: r.performance || null, // dualAnchor() result, or null
  };
}

function sideWord(side) {
  return side === "SELL" ? "sold" : "bought";
}

// The $amount + weight/dates line — every number carries its "of what / when / lag".
function contextLine(it) {
  const parts = [];
  const amt = money(it.amountMid) || it.amountText;
  if (amt) parts.push(amt);
  if (it.transactionDate) parts.push(`traded ${it.transactionDate}`);
  if (it.filingDate) parts.push(`filed ${it.filingDate}`);
  const p = it.performance;
  if (p && p.lagDays != null) parts.push(`${plural(p.lagDays, "day")} filing lag`);
  return parts.join(" · ");
}

// The AAOIFI line — the three ratios + the thresholds, so the reader sees WHY.
function aaoifiLine(it) {
  if (it.label === "unscreened") return "AAOIFI: unscreened — hidden from the app until screened.";
  const ratios = `debt ${ratioStr(it.debtPct)} · cash ${ratioStr(it.cashPct)} · impure ${ratioStr(it.impurePct)}`;
  const thr = `(AAOIFI <${AAOIFI.debtMax}/<${AAOIFI.cashMax}/<${AAOIFI.impureMax})`;
  return `AAOIFI: ${VERDICT_WORD[it.label] || it.label} — ${ratios} ${thr}`;
}

// The performance line — dual anchor, neutral, with the freshness caveat. "Pending" when no price.
function performanceLine(it) {
  const p = it.performance;
  if (!p || p.sinceDisclosed == null) return "Performance: pending — shown once the price cache catches up.";
  const now = money(p.now);
  const entry = money(p.disclosedClose);
  const head = entry && now ? `${entry} → ${now} · ` : "";
  let line = `Performance: ${head}${pctArrow(p.sinceDisclosed)} since disclosed`;
  if (p.sincePublic != null) line += ` · ${pctArrow(p.sincePublic)} since public`;
  if (p.freshness) line += `\n     ⚠ ${p.freshness}`;
  return line;
}

// A plain-language one-line "read" so the setup is judgeable at a glance.
export function readLine(it) {
  const act = `${it.actor} ${sideWord(it.side)} ${it.ticker}`;
  let verdict;
  if (it.label === "clean") verdict = "Compliant on all three AAOIFI ratios.";
  else if (it.label === "purify") verdict = "Compliant but carries some impure income — purify at sale.";
  else if (it.label === "fail") {
    const why =
      num(it.debtPct) > AAOIFI.debtMax ? `debt ${ratioStr(it.debtPct)} > ${AAOIFI.debtMax}%`
      : num(it.cashPct) > AAOIFI.cashMax ? `cash ${ratioStr(it.cashPct)} > ${AAOIFI.cashMax}%`
      : num(it.impurePct) > AAOIFI.impureMax ? `impure ${ratioStr(it.impurePct)} > ${AAOIFI.impureMax}%`
      : "prohibited business activity";
    verdict = `Fails AAOIFI (${why}).`;
  } else verdict = "Not yet screened.";
  const p = it.performance;
  const perf = p && p.sinceDisclosed != null
    ? ` ${p.sinceDisclosed >= 0 ? "Up" : "Down"} ${Math.abs(p.sinceDisclosed).toFixed(1)}% since the trade was disclosed${p.freshness ? " — " + p.freshness.replace(/\.$/, "") : ""}.`
    : "";
  return `${act}. ${verdict}${perf}`;
}

/**
 * Build the digest model from enriched records.
 * @param records  array of disclosure records (verdict recomputed, performance attached)
 * @param opts     { date:'YYYY-MM-DD', windowHours:Number }
 */
export function buildDigest(records = [], opts = {}) {
  const date = opts.date || new Date().toISOString().slice(0, 10);
  const windowHours = opts.windowHours || 24;
  const items = (records || []).map(norm);

  // Unscreened names are HIDDEN from the app everywhere — count them, but never surface them
  // as if compliant. Screened = has a real verdict.
  const screened = items.filter((it) => it.label && it.label !== "unscreened");
  const hiddenUnscreened = items.length - screened.length;

  const counts = {
    total: screened.length,
    clean: screened.filter((it) => it.label === "clean").length,
    purify: screened.filter((it) => it.label === "purify").length,
    fail: screened.filter((it) => it.label === "fail").length,
    hiddenUnscreened,
    portfolios: new Set(screened.map((it) => it.actor)).size,
  };

  // Top mover by |since-disclosed| among names with real performance.
  let topMover = null;
  for (const it of screened) {
    const s = it.performance && it.performance.sinceDisclosed;
    if (s == null || !isFinite(s)) continue;
    if (!topMover || Math.abs(s) > Math.abs(topMover.performance.sinceDisclosed)) topMover = it;
  }

  // Group by portfolio, newest filings first inside each.
  const byActor = new Map();
  for (const it of screened) {
    if (!byActor.has(it.actor)) byActor.set(it.actor, { actor: it.actor, kind: it.kind, items: [] });
    byActor.get(it.actor).items.push(it);
  }
  const portfolios = [...byActor.values()].sort((a, b) => b.items.length - a.items.length);

  return { date, windowHours, counts, topMover, portfolios, empty: screened.length === 0 };
}

// ---- subject ----
export function digestSubject(model) {
  if (model.empty) return `Mizān daily — ${model.date}: no new qualifying disclosures`;
  const c = model.counts;
  const bits = [];
  if (c.clean) bits.push(`${c.clean} permissible`);
  if (c.purify) bits.push(`${c.purify} purify`);
  if (c.fail) bits.push(`${c.fail} not permissible`);
  return `Mizān daily — ${model.date}: ${plural(c.total, "disclosure")} · ${bits.join(" · ")}`;
}

const DISCLAIMER =
  "Intelligence, not advice — not a fatwa and not a brokerage. Screening is AAOIFI Standard No. 21 (30/30/5): interest-bearing debt < 30% of market cap, cash + interest-bearing securities < 30%, non-permissible income < 5% of revenue. An automated indicator; confirm with a qualified scholar.";

// ---- plaintext (what the email assistant reads) ----
export function renderDigestText(model) {
  const L = [];
  L.push(`MIZĀN — DAILY DIGEST · ${model.date}`);
  L.push("=".repeat(52));
  if (model.empty) {
    L.push("");
    L.push(`No new qualifying disclosures in the last ${plural(model.windowHours, "hour")}.`);
    if (model.counts.hiddenUnscreened) {
      L.push(`(${plural(model.counts.hiddenUnscreened, "name")} came in unscreened and are held back until screened.)`);
    }
    L.push("");
    L.push(DISCLAIMER);
    return L.join("\n");
  }
  const c = model.counts;
  L.push(
    `${plural(c.total, "disclosure")} across ${plural(c.portfolios, "portfolio")} · ` +
      `${c.clean} permissible · ${c.purify} purify-at-sale · ${c.fail} not permissible` +
      (c.hiddenUnscreened ? ` · ${c.hiddenUnscreened} unscreened (hidden)` : ""),
  );
  if (model.topMover) {
    const t = model.topMover;
    L.push(`Top mover: ${t.ticker} ${pctArrow(t.performance.sinceDisclosed)} since disclosed`);
  }

  for (const grp of model.portfolios) {
    L.push("");
    L.push(`● ${grp.actor}${grp.kind ? ` (${grp.kind})` : ""}`);
    for (const it of grp.items) {
      L.push(`  ${sideWord(it.side).toUpperCase()} ${it.ticker}${it.company ? ` — ${it.company}` : ""}${it.sector ? ` · ${it.sector}` : ""}`);
      const ctx = contextLine(it);
      if (ctx) L.push(`  ${ctx}`);
      L.push(`  ${aaoifiLine(it)}`);
      L.push(`  ${performanceLine(it)}`);
      L.push(`  Read: ${readLine(it)}`);
      L.push("");
    }
  }
  L.push(DISCLAIMER);
  return L.join("\n").replace(/\n{3,}/g, "\n\n");
}

// ---- HTML (for the owner's eye; the assistant can use either) ----
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
}
export function renderDigestHtml(model) {
  const ink = "#0f172a", mut = "#475569", line = "#e2e8f0", cobalt = "#1f4bd8";
  const wrap = (inner) =>
    `<!doctype html><html><body style="margin:0;background:#f8fafc;padding:24px 0;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:${ink}">` +
    `<div style="max-width:640px;margin:0 auto;background:#fff;border:1px solid ${line};border-radius:12px;overflow:hidden">` +
    `<div style="padding:20px 24px;border-bottom:1px solid ${line}">` +
    `<div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:${mut}">Mizān · Daily digest</div>` +
    `<div style="font-size:20px;font-weight:700;margin-top:2px">${esc(model.date)}</div></div>` +
    `<div style="padding:8px 24px 24px">${inner}</div>` +
    `<div style="padding:16px 24px;border-top:1px solid ${line};font-size:11px;line-height:1.5;color:${mut}">${esc(DISCLAIMER)}</div>` +
    `</div></body></html>`;

  if (model.empty) {
    let b = `<p style="color:${mut};font-size:14px">No new qualifying disclosures in the last ${esc(plural(model.windowHours, "hour"))}.</p>`;
    if (model.counts.hiddenUnscreened)
      b += `<p style="color:${mut};font-size:12px">${esc(plural(model.counts.hiddenUnscreened, "name"))} came in unscreened and are held back until screened.</p>`;
    return wrap(b);
  }

  const c = model.counts;
  const chip = (label, n, hue) =>
    n ? `<span style="display:inline-block;margin:2px 6px 2px 0;padding:3px 9px;border-radius:999px;background:${hue}14;color:${hue};font-size:12px;font-weight:600">${n} ${esc(label)}</span>` : "";
  let head =
    `<p style="font-size:14px;margin:10px 0 4px">${esc(plural(c.total, "disclosure"))} across ${esc(plural(c.portfolios, "portfolio"))}</p>` +
    `<div style="margin:0 0 6px">${chip("permissible", c.clean, VERDICT_HUE.clean)}${chip("purify-at-sale", c.purify, VERDICT_HUE.purify)}${chip("not permissible", c.fail, VERDICT_HUE.fail)}${c.hiddenUnscreened ? `<span style="font-size:12px;color:${mut}">· ${c.hiddenUnscreened} unscreened (hidden)</span>` : ""}</div>`;
  if (model.topMover) {
    const t = model.topMover;
    head += `<p style="font-size:13px;color:${ink};margin:4px 0 0">Top mover: <b>${esc(t.ticker)}</b> <span style="color:${ink}">${esc(pctArrow(t.performance.sinceDisclosed))}</span> <span style="color:${mut}">since disclosed</span></p>`;
  }

  const groups = model.portfolios
    .map((grp) => {
      const rows = grp.items
        .map((it) => {
          const hue = VERDICT_HUE[it.label] || VERDICT_HUE.unscreened;
          const ctx = contextLine(it);
          const p = it.performance;
          const perf =
            p && p.sinceDisclosed != null
              ? `${money(p.disclosedClose) && money(p.now) ? esc(money(p.disclosedClose)) + " → " + esc(money(p.now)) + " · " : ""}${esc(pctArrow(p.sinceDisclosed))} since disclosed${p.sincePublic != null ? " · " + esc(pctArrow(p.sincePublic)) + " since public" : ""}`
              : "pending — shown once the price cache catches up";
          const fresh = p && p.freshness ? `<div style="font-size:12px;color:${mut};margin-top:2px">⚠ ${esc(p.freshness)}</div>` : "";
          return (
            `<div style="padding:12px 0;border-top:1px solid ${line}">` +
            `<div style="font-size:14px;font-weight:600">${esc(sideWord(it.side).toUpperCase())} ${esc(it.ticker)}` +
            `<span style="font-weight:400;color:${mut}">${it.company ? " — " + esc(it.company) : ""}${it.sector ? " · " + esc(it.sector) : ""}</span></div>` +
            (ctx ? `<div style="font-size:12px;color:${mut};margin-top:2px">${esc(ctx)}</div>` : "") +
            `<div style="font-size:13px;margin-top:4px"><span style="color:${hue};font-weight:600">${esc(VERDICT_WORD[it.label] || it.label)}</span> ` +
            `<span style="color:${mut}">· debt ${esc(ratioStr(it.debtPct))} · cash ${esc(ratioStr(it.cashPct))} · impure ${esc(ratioStr(it.impurePct))} (AAOIFI &lt;${AAOIFI.debtMax}/&lt;${AAOIFI.cashMax}/&lt;${AAOIFI.impureMax})</span></div>` +
            `<div style="font-size:13px;margin-top:3px;color:${ink}">${perf}</div>${fresh}` +
            `<div style="font-size:13px;margin-top:4px;color:${ink}">${esc(readLine(it))}</div>` +
            `</div>`
          );
        })
        .join("");
      return (
        `<div style="margin-top:18px"><div style="font-size:14px;font-weight:700;color:${cobalt}">${esc(grp.actor)}` +
        `${grp.kind ? `<span style="font-weight:400;color:${mut};font-size:12px"> · ${esc(grp.kind)}</span>` : ""}</div>${rows}</div>`
      );
    })
    .join("");

  return wrap(head + groups);
}

// One call the sender uses: returns { subject, text, html } for the model.
export function renderDigest(model) {
  return { subject: digestSubject(model), text: renderDigestText(model), html: renderDigestHtml(model) };
}
