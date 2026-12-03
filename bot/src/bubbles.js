// C / P reversal bubbles: the same port of files/tos/Reversal_Bubbles_8_13_21_48.ts that the journal chart draws
// (index.html reversalBubbles). ZigZag on EMA 5 of high / low; "atr reversal" 3.0 on 1m, 2.0 on 3m. It repaints:
// `confirmed` = price has since moved the full reversal amount, so that turn can no longer move.
const ema = (v, n) => { const k = 2 / (n + 1); let e = null; return v.map((x) => (e = e === null ? x : x * k + e * (1 - k))); };

export function reversalBubbles(b, atrRev) {
  const n = b.length; if (n < 20) return [];
  const ph = ema(b.map((x) => x.high), 5), pl = ema(b.map((x) => x.low), 5);
  let atr = b[0].high - b[0].low;
  const rev = b.map((x, i) => { if (i) { const c = b[i - 1].close; atr += (Math.max(x.high - x.low, Math.abs(x.high - c), Math.abs(x.low - c)) - atr) / 5; } return Math.max(x.close * 0.01 / 100, 0.05, atrRev * atr); });
  const piv = []; let dir = 0, hi = 0, lo = 0;
  for (let i = 1; i < n; i++) {
    if (dir >= 0 && ph[i] >= ph[hi]) hi = i;
    if (dir <= 0 && pl[i] <= pl[lo]) lo = i;
    if (dir >= 0 && i > hi && ph[hi] - pl[i] >= rev[i]) { piv.push({ i: hi, top: true, ok: true }); dir = -1; lo = i; }
    else if (dir <= 0 && i > lo && ph[i] - pl[lo] >= rev[i]) { piv.push({ i: lo, top: false, ok: true }); dir = 1; hi = i; }
  }
  if (dir) piv.push({ i: dir > 0 ? hi : lo, top: dir > 0, ok: false });
  const out = [];
  piv.forEach((v, k) => {
    const end = k + 1 < piv.length ? piv[k + 1].i : n - 1;
    for (let j = v.i + 1; j <= end; j++) if (v.top ? ph[j] < ph[v.i] : pl[j] > pl[v.i]) { out.push({ i: j, pivot: v.i, call: !v.top, price: v.top ? b[j].high : b[j].low, confirmed: v.ok }); break; }
  });
  return out;
}

// +1 calls only, -1 puts only, 0 stand aside: EMA 8 vs 21 on the 10m and the 1h bar BEFORE the one holding `at`
export function bubbleTrend(bars10, bars60, at) {
  const one = (h) => {
    let j = -1; while (j + 1 < h.length && h[j + 1].datetime <= at) j++;
    if (j < 1) return null;
    const cl = h.slice(0, j).map((x) => x.close);
    return ema(cl, 8).at(-1) > ema(cl, 21).at(-1);
  };
  const a = one(bars10), b = one(bars60);
  return a === true && b === true ? 1 : a === false && b === false ? -1 : 0;
}

// Confluence score 0-5 for a bubble at bar i (same five checks as the thinkorswim study, scripts/bubble-filter-test.mjs):
// daily ATR trigger side, oscillator stretched (12 bars), oscillator back out of the zone (6 bars), side of the 48 EMA, side of today's open.
// `D` = { pdc, atr } (yesterday's close and daily ATR). Returns { score, parts }.
export function bubbleScore(b, i, call, D) {
  const cl = b.map((x) => x.close), e21 = ema(cl, 21), e48 = ema(cl, 48), s = call ? 1 : -1;
  let a = b[0].high - b[0].low; const atr = b.map((x, k) => { if (k) { const c = b[k - 1].close; a += (Math.max(x.high - x.low, Math.abs(x.high - c), Math.abs(x.low - c)) - a) / 14; } return a; });
  const osc = ema(cl.map((c, k) => ((c - e21[k]) / (3 * atr[k])) * 100), 3);
  const day = Math.floor(b[i].datetime / 86400000); let k0 = i; while (k0 > 0 && Math.floor(b[k0 - 1].datetime / 86400000) === day) k0--;
  const trig = D && D.atr && D.pdc ? (call ? cl[i] > D.pdc + 0.236 * D.atr : cl[i] < D.pdc - 0.236 * D.atr) : false;
  const w12 = osc.slice(Math.max(0, i - 12), i + 1), stretched = call ? Math.min(...w12) <= -61.8 : Math.max(...w12) >= 61.8;
  let left = false; for (let k = Math.max(1, i - 6); k <= i; k++) if (call ? osc[k - 1] <= -61.8 && osc[k] > -61.8 : osc[k - 1] >= 61.8 && osc[k] < 61.8) left = true;
  const parts = { trig, stretched, left, ema48: (cl[i] - e48[i]) * s > 0, dayOpen: (cl[i] - b[k0].open) * s > 0 };
  return { score: Object.values(parts).filter(Boolean).length, parts };
}
