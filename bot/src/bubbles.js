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
