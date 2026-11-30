import { phaseCtx } from "./levels.js";
// Self-training: after every close the bot re-scores what worked and adjusts what it trades and how it exits.
//
// Data it learns from:
//   - the scorecard ("bot:stats"): every signal, graded in R on the underlying, whether traded or not
//     (so a setup that was switched off keeps being measured and can be switched back on)
//   - paper trades ("paper:trades"): real option results (counted double), plus each trade's option price path,
//     followed for 30 minutes after the exit so other exit settings can be replayed
//
// What it changes (paper only; every change is posted to #signals and listed in the journal):
//   1. setup families on/off: off when 15+ results average worse than -0.15R (shrunk toward 0, so a few results can't decide)
//   2. context adjustments: time window, chop, gamma regime, with/against your plan, VIX agreement
//   3. minimum A/A+ score: raised when a score band loses money, lowered again when it recovers
//   4. exit settings (stop, target 1, time stop): walk-forward test, older 70% of trades to fit, newest 30% to check;
//      a change is kept only if it is better on both
// Hard limits it can never change: stop at most -30% (max loss 15% of the account), sizing, daily limits, entry window.

// SCALP exits (user 2026-11-16): "focus on scalps", then "cut losers fast, let winners run, trailing stop once above +20%".
// Losers: -15% premium stop + 6-minute time stop. Winners: breakeven at +15%, a trailing stop from +20% that keeps 60% of
// the best gain, 1 of 3 banked at +40%, then the trail tightens to 75-80%; a runner can sit 15 min without a new high.
export const DEFAULT_PARAMS = {
  stopPct: 0.15,      // premium stop (cut losers fast)
  t1Pct: 0.40,        // target 1: bank 1 of 3, the rest trails
  bePct: 0.15,        // stop to breakeven
  lockPct: 0.25,      // at +25% ...
  lockTo: 0.10,       // ... stop at least +10%
  trailFrom: 0.20,    // trailing stop starts once the option is +20%
  trailKeep: 0.60,    // ... keeping 60% of the best gain (before target 1)
  runnerStop2: 0.20,  // 2+ contracts: runner stop after target 1
  runnerStop1: 0.25,  // 1 contract: stop after target 1
  keep2: 0.75,        // after target 1 the trail keeps 75% of the best gain (80% with 1 contract)
  keep1: 0.80,
  timeStopMin: 15,    // backstop only: still red after 15 minutes (and never +10%); structure / flow exits do the real work
  timeStopGain: 0.10,
  stallMin: 15,       // runner makes no new high for 15 minutes: out (let winners run)
  lvlScale: false,    // Saty style: sell half at the first key level reached beyond the entry, then a breakeven stop on the runner
};
export const SCALP_V = 4;   // bump to re-apply the scalp exits over learned params
export const DEFAULT_MODEL = { v: 0, updated: null, lastRun: null, fams: {}, feats: {}, minScore: 70, threshold: -0.15, params: { ...DEFAULT_PARAMS }, changes: [] };

const PRIOR = 10;      // results worth of "0R" every average starts from
const MIN_N = 15;      // results needed before a family can be switched off ...
const MIN_DAYS = 3;    // ... from at least 3 different days (one bad day can't switch a setup off)
const OFF_R = -0.15;
// setups the user wants kept on whatever the numbers say (11/18: "I need the leaderboard shakeout"); they keep being graded and shown
const PINNED_ON = new Set(["lbinc"]);
const ON_R = 0;        // a switched-off family comes back above this
const r2 = (x) => Math.round(x * 100) / 100;

export const FAM_NAMES = {
  star: "A/A+ setups", mom: "Momentum", flip: "Phase flip", squeeze: "Squeeze", box: "10m compression breakout",
  div1m: "1m divergence", div3m: "3m divergence", cbox1m: "1m compression breakout", cbox3m: "3m compression breakout",
  "plan-trigger": "Your plan triggers", you: "Your training setups", eye: "Eye of Sauron", maxpain: "LB max pain", lbshake: "LB shakeout watch", pb21: "21 EMA pullback", tlbrk: "Trendline break", vomy: "Vomy / iVomy", orb: "Opening range break", orb1m: "1m ORB break (open)", flip1m: "1m cloud flip scalp", rev1m: "Early reversal (1m, watch)", lbinc: "LB shakeout incoming", x21: "3m 21×200 cross", atrhold: "Scalp ATR retest (1m)", conv1m: "1m ribbon flip + conviction", conv3m: "3m ribbon flip + conviction", myline: "Your lines (bounce)", orrt: "OR break & retest (15m)", orsw: "OR sweep + engulfing (watch)", gexbreak: "GEX wall break (-GEX)", gexreject: "GEX wall rejection (+GEX)", gexflip: "GEX regime change", eodplan: "EOD GEX follow/fade call", eodshake: "EOD final 20", pb8: "8 EMA ride", trend: "Trend day alerts", gg: "Golden Gate", ggo: "Golden Gate go", ggpb: "Golden Gate pullback", atr1: "±1 ATR snap-back", bo1m: "1m breakout scalp (AM)", eodfade: "EOD fakeout fade", ckl10: "10m checklist pullback", highlander: "Highlander", open: "Opening read", bub1m: "1m C / P bubble", bub3m: "3m C / P bubble",
};
export const famOf = (key) => {
  const [p, a, b] = String(key).split(":");
  if (p === "div" || p === "cbox") return p + a;
  if (p === "plan") return /^scn/.test(b || "") ? "plan-scenario" : "plan-trigger";
  return p;
};
export const windowOf = (etStr) => {
  const [h, m] = String(etStr || "0:0").split(":").map(Number), mm = h * 60 + m;
  return mm < 630 ? "open" : mm < 690 ? "morning" : mm < 810 ? "midday" : mm < 900 ? "afternoon" : "late";
};
// context features of a signal / candidate / trade
export function features(x) {
  const c = x.ctx || {};
  return {
    grade: x.kind === "star" || x.fam === "star" ? x.grade || "A" : null,
    win: windowOf(x.et),
    chop: c.chop == null ? null : c.chop ? "choppy" : "trending",
    gex: c.gex || null,
    plan: c.plan || null,
    vix: c.vix == null ? null : c.vix ? "agrees" : "disagrees",
    trend: c.trend || null,
    flow: c.flow || null,
    phase: c.phase || null,
    mag7: c.mag7 || null,
    rib10: c.rib10 || null,     // 10m Pivot Ribbon with / mixed / against the trade
    dayAtr: c.dayAtr || null,   // entry beyond the 10m Day call / put trigger on the trade's side
    lvl: c.lvl || null,         // entry on a 1m Scalp ATR level, a 10m Day ATR level, both (confluence) or none
    phaseD: c.phaseD || null,
    ribW: c.ribW || null,
    ribM: c.ribM || null,
  };
}
const shrunk = (sum, n) => sum / (n + PRIOR);

// Should the paper bot take this candidate? Returns { ok, est, why }.
export function decide(model, cand) {
  const m = model || DEFAULT_MODEL;
  const F = m.fams[cand.fam];
  if (F && F.off && !PINNED_ON.has(cand.fam)) return { ok: false, est: F.r, why: `${FAM_NAMES[cand.fam] || cand.fam} is switched off by learning (${F.n} results, avg ${F.r}R)` };
  if (cand.fam === "star" && cand.score != null && cand.score < m.minScore) return { ok: false, why: `score ${cand.score} under the learned minimum ${m.minScore}` };
  let est = F ? F.r : 0;
  // your ✅/❌ reactions on this kind of signal
  const fb = m.fb && m.fb[cand.fam];
  if (fb && fb.adj) est += fb.adj;
  const parts = [];
  for (const [k, v] of Object.entries(features(cand))) {
    const adj = v != null && m.feats[k + "=" + v];
    if (adj) { est += adj.adj; if (Math.abs(adj.adj) >= 0.05) parts.push(`${k} ${v} ${adj.adj > 0 ? "+" : ""}${adj.adj}R`); }
  }
  est = r2(est);
  if (est < m.threshold) return { ok: false, est, why: `expected ${est}R is under ${m.threshold}R (${parts.join(", ") || "history"})` };
  return { ok: true, est, why: parts.join(", ") };
}

// Replays one option price path (premium % change per minute from entry) with exit settings P.
export function replay(path, P, two) {
  let stop = -P.stopPct, best = 0, bestAt = 0, t1 = false, realized = 0, open = 1;
  for (let i = 0; i < path.length; i++) {
    const pct = path[i];
    if (pct > best) { best = pct; bestAt = i; }
    if (best >= P.bePct) stop = Math.max(stop, 0);
    if (best >= 0.15) stop = Math.max(stop, 0.03);               // user rule: a green trade (+15%) never goes red
    if (best >= 0.6) stop = Math.max(stop, 0.85 * best);         // user rule: tight trail above +60%
    if (best >= 1) stop = Math.max(stop, 1);                     // user rule: a double is never given back
    if (best >= (P.trailFrom ?? 9)) stop = Math.max(stop, (P.trailKeep ?? 0.6) * best);
    if (best >= P.lockPct) stop = Math.max(stop, P.lockTo);
    if (!t1 && pct >= P.t1Pct) {
      t1 = true;
      if (two) { realized += 0.5 * pct; open = 0.5; stop = Math.max(stop, P.runnerStop2); } else stop = Math.max(stop, P.runnerStop1);
    }
    if (t1) stop = Math.max(stop, (two ? P.keep2 : P.keep1) * best);
    if (pct <= stop) return realized + open * pct;
    if (!t1 && i >= P.timeStopMin && best < P.timeStopGain && pct <= 0) return realized + open * pct;   // only losing trades are timed out
    if (t1 && i - bestAt >= P.stallMin) return realized + open * pct;
  }
  return realized + open * (path.length ? path[path.length - 1] : 0);
}
const avgReplay = (trades, P) => trades.reduce((s, x) => s + replay(x.path, P, x.qty >= 2), 0) / (trades.length || 1);

// The nightly training run. Returns { model, changes }.
// extra: { replay: past-data signal results (weight 0.5), training: your #spx-training posts with results (weight 1.5),
//          feedback: your ✅/❌ reactions on #signals posts }
export function learn(prev, statsItems, trades, today, extra = {}) {
  const m = JSON.parse(JSON.stringify(prev || DEFAULT_MODEL));
  m.params = { ...DEFAULT_PARAMS, ...m.params };
  const changes = [];
  const clampR = (r) => Math.max(-1.5, Math.min(4, r));
  // samples: live signals graded in R (last 1500, weight 1), paper trades in R of their dollar risk (weight 2)
  const sig = (statsItems || []).filter((x) => x.R != null).slice(-1500)
    .map((x) => ({ date: x.date, fam: x.fam || famOf(x.key || "") || kindFam(x), kind: x.kind, grade: x.grade, score: x.score, et: x.et, ctx: x.ctx, R: clampR(x.R), w: 1 }));
  const pt = (trades || []).filter((x) => x.R != null).map((x) => ({ ...x, R: clampR(x.R), w: x.data ? 1 : 2, paper: true }));   // data-collector trades: weight 1
  const rp = (extra.replay || []).filter((x) => x.R != null).map((x) => ({ ...x, R: clampR(x.R), w: 0.5 }));
  // your own setups: result % on the option ÷ 30% (a full stop) = R; context from the snapshot taken when you posted
  const tp = (extra.training || []).map(trainingSample).filter(Boolean);
  const all = [...sig, ...pt, ...rp, ...tp].filter((x) => x.fam);
  const tot = all.reduce((s, x) => s + x.w, 0), sumAll = all.reduce((s, x) => s + x.R * x.w, 0);
  const base = shrunk(sumAll, tot);

  // 1. families
  const byFam = {};
  for (const x of all) { const f = (byFam[x.fam] = byFam[x.fam] || { n: 0, sum: 0, wins: 0, trades: 0, days: new Set() }); f.days.add(x.date); f.n += x.w; f.sum += x.R * x.w; if (x.R > 0) f.wins += x.w; if (x.paper) f.trades++; }
  for (const [fam, f] of Object.entries(byFam)) {
    const r = r2(shrunk(f.sum, f.n)), was = m.fams[fam] && m.fams[fam].off;
    const off = PINNED_ON.has(fam) ? false : was ? !(r > ON_R) : f.n >= MIN_N && f.days.size >= MIN_DAYS && r < OFF_R;
    if (off !== !!was) changes.push(`${off ? "⛔ Switched OFF" : "✅ Switched back ON"}: ${FAM_NAMES[fam] || fam} (${f.n} results, avg ${r}R, win ${Math.round((f.wins / f.n) * 100)}%)`);
    m.fams[fam] = { n: f.n, days: f.days.size, r, win: r2(f.wins / f.n), trades: f.trades, off };
  }

  // 2. context adjustments (difference from the overall average, shrunk; only with 8+ results)
  const feats = {};
  for (const x of all) for (const [k, v] of Object.entries(features(x))) {
    if (v == null) continue;
    const f = (feats[k + "=" + v] = feats[k + "=" + v] || { n: 0, sum: 0 }); f.n += x.w; f.sum += x.R * x.w;
  }
  const newFeats = {};
  for (const [k, f] of Object.entries(feats)) {
    if (f.n < 8) continue;
    const adj = r2(Math.max(-0.5, Math.min(0.5, shrunk(f.sum, f.n) - base)));
    newFeats[k] = { n: f.n, adj };
    const old = m.feats[k] ? m.feats[k].adj : 0;
    if (Math.abs(adj - old) >= 0.15) changes.push(`📊 ${k.replace("=", ": ")} now ${adj > 0 ? "+" : ""}${adj}R (was ${old > 0 ? "+" : ""}${old}R, ${f.n} results)`);
  }
  m.feats = newFeats;

  // 3. minimum A/A+ score
  const band = (lo, hi) => { const b = all.filter((x) => x.fam === "star" && x.score != null && x.score >= lo && x.score < hi); const n = b.reduce((s, x) => s + x.w, 0); return { n, r: shrunk(b.reduce((s, x) => s + x.R * x.w, 0), n) }; };
  const b70 = band(70, 80), b80 = band(80, 90);
  const days = new Set(all.map((x) => x.date)).size;
  const minScore = days < MIN_DAYS ? m.minScore : b70.n >= MIN_N && b70.r < OFF_R ? (b80.n >= MIN_N && b80.r < OFF_R ? 90 : 80) : 70;
  if (minScore !== m.minScore) changes.push(`🎚️ Minimum A/A+ score ${m.minScore} → ${minScore} (70-79: ${b70.n} results ${r2(b70.r)}R; 80-89: ${b80.n} results ${r2(b80.r)}R)`);
  m.minScore = minScore;

  // 4. exit settings, walk-forward, from paper trades with a price path
  const withPath = (trades || []).filter((x) => Array.isArray(x.path) && x.path.length >= 3).sort((a, b) => a.at - b.at).slice(-200);
  if (withPath.length >= 20) {
    const cut = Math.floor(withPath.length * 0.7), fit = withPath.slice(0, cut), check = withPath.slice(cut);
    const cur = m.params;
    let best = cur, bestFit = avgReplay(fit, cur);
    for (const stopPct of [0.1, 0.15, 0.2]) for (const t1Pct of [0.3, 0.4, 0.6, 0.8]) for (const timeStopMin of [10, 15, 20]) {   // scalp-centred grid (user: focus on scalps)
      const P = { ...cur, stopPct, t1Pct, timeStopMin };
      const s = avgReplay(fit, P);
      if (s > bestFit) { bestFit = s; best = P; }
    }
    const curFit = avgReplay(fit, cur), curChk = avgReplay(check, cur), newChk = avgReplay(check, best);
    if (best !== cur && bestFit - curFit >= 0.02 && newChk - curChk >= 0.02) {
      changes.push(`🎯 Exits: stop −${Math.round(cur.stopPct * 100)}% → −${Math.round(best.stopPct * 100)}%, target 1 +${Math.round(cur.t1Pct * 100)}% → +${Math.round(best.t1Pct * 100)}%, time stop ${cur.timeStopMin} → ${best.timeStopMin} min `
        + `(fit ${Math.round(curFit * 100)}% → ${Math.round(bestFit * 100)}% avg per trade; check on newer trades ${Math.round(curChk * 100)}% → ${Math.round(newChk * 100)}%)`);
      m.params = { ...best, stopPct: Math.min(0.3, best.stopPct) };
    }
  }

  m.base = r2(base);
  // your reactions: each family gets up to ±0.3R from your ✅ vs ❌ (5 neutral votes of prior)
  const fbNew = {};
  for (const x of extra.feedback || []) { if (!x.fam) continue; const f = (fbNew[x.fam] = fbNew[x.fam] || { up: 0, down: 0 }); if (x.v > 0) f.up++; else if (x.v < 0) f.down++; }
  for (const [fam, f] of Object.entries(fbNew)) {
    f.adj = r2((0.3 * (f.up - f.down)) / (f.up + f.down + 5));
    const old = (m.fb && m.fb[fam] && m.fb[fam].adj) || 0;
    if (Math.abs(f.adj - old) >= 0.1) changes.push(`👍 Your reactions on ${FAM_NAMES[fam] || fam}: ${f.up} ✅ / ${f.down} ❌ → ${f.adj > 0 ? "+" : ""}${f.adj}R`);
  }
  m.fb = fbNew;
  m.samples = { signals: sig.length, trades: pt.length, replay: rp.length, training: tp.length, feedback: (extra.feedback || []).length };
  m.lastRun = today;
  if (changes.length) {
    m.v = (m.v || 0) + 1;
    m.updated = today;
    m.changes = [...changes.map((text) => ({ date: today, v: m.v, text })), ...(m.changes || [])].slice(0, 60);
  }
  return { model: m, changes };
}
// older scorecard rows have no family: derive it from the kind and title
// one of your #spx-training posts with a result -> a learning sample
function trainingSample(x) {
  if (!x || !x.result) return null;
  const r = String(x.result).toLowerCase();
  const pct = r.match(/([+\-]?\d+(?:\.\d+)?)\s*%/);
  const R = pct ? +pct[1] / 30 : /win|won/.test(r) ? 1 : /loss|lost/.test(r) ? -1 : /be|breakeven|scratch/.test(r) ? 0 : null;
  if (R == null) return null;
  const c = x.context || {}, dir = x.dir;
  const t = x.time || (c.late ? null : x.postedAt && new Date(x.postedAt).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour12: false, hour: "2-digit", minute: "2-digit" }));
  const fresh = !c.late;   // a snapshot taken long after the trade only tells the time (when you wrote it)
  const vixAgree = c.vixDir && dir ? (dir === "bull") === (c.vixDir === "falling") : null;
  return { date: x.date, fam: "you", kind: "you", et: t, R: Math.max(-1.5, Math.min(4, R)), w: 1.5,
    ctx: fresh ? { chop: c.choppy ?? null, gex: c.gamma ? (c.gamma.aboveFlip ? "positive" : "negative") : null, vix: vixAgree,
      plan: c.planSide && dir ? (c.planSide === "range" ? "between" : (c.planSide === "calls") === (dir === "bull") ? "with" : "against") : null,
      phase: c.osc10 && dir ? phaseCtx(c.osc10, dir) : null } : {} };
}
export function kindFam(x) {
  if (x.kind === "star") return "star";
  if (x.kind === "momentum") return "mom";
  if (x.kind === "phase") return /SQUEEZE/.test(x.title) ? "squeeze" : /COMPRESSION/.test(x.title) ? "box" : "flip";
  if (x.kind === "setup") { const tf = /\b1m\b/.test(x.title) ? "1m" : "3m"; return /DIVERGENCE/.test(x.title) ? "div" + tf : /COMPRESSION/.test(x.title) ? "cbox" + tf : null; }
  if (x.kind === "plan") return "plan-trigger";
  return null;
}
