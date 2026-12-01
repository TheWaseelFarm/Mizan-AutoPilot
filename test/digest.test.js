// Self-test for the daily-digest builder/renderer. Run: npm test
import assert from "node:assert";

import {
  buildDigest, renderDigestText, renderDigest, digestSubject, readLine, money, pctArrow, plural,
} from "../api/_lib/digest.js";

let pass = 0;
const ok = (c, m) => {
  assert.ok(c, m);
  pass++;
};

// --- formatting ---
ok(money(2400000) === "$2.4M", "money: millions");
ok(money(8000) === "$8K", "money: thousands");
ok(money(null) === null, "money: missing -> null (never fabricate)");
ok(pctArrow(18.52) === "▲18.5%", "pctArrow: up");
ok(pctArrow(-21.3) === "▼21.3%", "pctArrow: down");
ok(plural(1, "disclosure") === "1 disclosure" && plural(2, "disclosure") === "2 disclosures", "plural agrees with count");

// --- records: one clean (with perf), one fail (debt>30), one unscreened (must be hidden) ---
const recs = [
  {
    actor: "Renaissance Technologies", kind: "13F Fund", side: "BUY", ticker: "NVDA",
    company: "NVIDIA Corp.", sector: "Semiconductors", amountMid: 32500,
    transactionDate: "2026-11-17", filingDate: "2026-11-25",
    impurePct: 0, debtPct: 12, cashPct: 8, label: "clean", screened: true,
    performance: { now: 168.4, disclosedClose: 142.1, sinceDisclosed: 18.5, sincePublic: 4.2, lagDays: 8, freshness: "Most of this move happened before it was public." },
  },
  {
    actor: "Global Value Fund", kind: "13F Fund", side: "SELL", ticker: "JPM",
    company: "JPMorgan Chase & Co.", sector: "Conventional banking", amountMid: 75000,
    transactionDate: "2026-11-11", filingDate: "2026-11-23",
    impurePct: 71, debtPct: 0, cashPct: 0, businessStatus: "fail", label: "fail", screened: true, performance: null,
  },
  {
    actor: "Mystery LP", side: "BUY", ticker: "ZZZ", impurePct: 0, debtPct: 0, cashPct: 0,
    label: "unscreened", screened: false,
  },
];

const model = buildDigest(recs, { date: "2026-12-01", windowHours: 24 });
ok(model.counts.total === 2, "counts: only screened names counted (unscreened excluded)");
ok(model.counts.clean === 1 && model.counts.fail === 1, "counts: verdict breakdown");
ok(model.counts.hiddenUnscreened === 1, "counts: unscreened are counted as hidden, never surfaced");
ok(model.counts.portfolios === 2, "counts: distinct portfolios");
ok(model.topMover && model.topMover.ticker === "NVDA", "top mover = largest |since-disclosed|");
ok(!model.portfolios.some((g) => g.items.some((it) => it.ticker === "ZZZ")), "unscreened name never appears in any portfolio group");

const subject = digestSubject(model);
ok(/2 disclosures/.test(subject) && /1 permissible/.test(subject) && /1 not permissible/.test(subject), "subject summarises the day");

const text = renderDigestText(model);
ok(text.includes("NVDA") && text.includes("JPM"), "text lists the names");
ok(text.includes("AAOIFI: Permissible") && text.includes("debt 12% · cash 8% · impure 0%"), "text shows verdict + the three ratios");
ok(text.includes("$142 → $168") && text.includes("▲18.5% since disclosed"), "text shows dual-anchor performance with context");
ok(text.includes("before it was public"), "text surfaces the freshness caveat");
ok(text.includes("pending"), "missing price renders 'pending', never a fabricated return");
ok(/AAOIFI Standard No\. 21/.test(text), "text carries the intelligence-not-advice disclaimer");

// fail read-line must name WHY it failed (the ratio that breached)
ok(/Fails AAOIFI \(impure 71% > 5%\)/.test(readLine(buildDigest([recs[1]], {}).portfolios[0].items[0])), "read line explains the failing ratio");

// quiet day
const quiet = buildDigest([recs[2]], { date: "2026-12-01", windowHours: 24 });
ok(quiet.empty === true, "all-unscreened window reads as empty (nothing qualifying)");
ok(/no new qualifying disclosures/i.test(digestSubject(quiet)), "quiet-day subject is explicit");
ok(/No new qualifying disclosures in the last 24 hours/.test(renderDigestText(quiet)), "quiet-day body still gives the assistant a daily read");

// render() returns all three parts; html is a full document
const r = renderDigest(model);
ok(r.subject && r.text && r.html.startsWith("<!doctype html>"), "renderDigest returns subject + text + html document");

console.log(`Digest: ${pass} checks PASSED`);
