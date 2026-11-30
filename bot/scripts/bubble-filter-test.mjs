// Which conditions did the winning C / P bubbles share?   node scripts/bubble-filter-test.mjs
// Same live-style entries / exits as bubble-live-test.mjs (with the 10m + 1h trend). Each filter is shown on the OLDER half of SPX,
// the NEWER half, and 9 other symbols it was not picked on. A filter only counts if it helps in all three.
import fs from "fs";
import { reversalBubbles, bubbleTrend } from "../src/bubbles.js";
const bar = (d, m, o, h, l, c) => ({ d, m, datetime: Date.parse(d + "T00:00:00Z") + m * 60000, open: o, high: h, low: l, close: c });
const L = fs.readFileSync("../data/spx_1m.csv", "utf8").trim().split(/\r?\n/), K = L[0].split(",");
const spx = L.slice(1).map((l) => { const o = Object.fromEntries(l.split(",").map((v, i) => [K[i], v])); return bar(o.date, +String(o.time).slice(0, 2) * 60 + +String(o.time).slice(3, 5), +o.open, +o.high, +o.low, +o.close); });
const others = ["SPY", "QQQ", "AAPL", "NVDA", "TSLA", "AMD", "META", "AMZN", "MSFT"].map((s) => [s, JSON.parse(fs.readFileSync(`../data/scalp_${s}.json`)).map((x) => bar(x.d, x.m, x.o, x.h, x.l, x.c))]);
const rth = (a) => a.filter((b) => b.m >= 570 && b.m < 960).sort((x, y) => x.datetime - y.datetime);
const agg = (bars, n) => { const out = []; for (const b of bars) { const s = Math.floor((b.m - 570) / n), x = out.at(-1);
  if (!x || x.d !== b.d || x.s !== s) out.push({ ...b, s, m: 570 + s * n, datetime: b.datetime - (b.m - 570 - s * n) * 60000 }); else { x.high = Math.max(x.high, b.high); x.low = Math.min(x.low, b.low); x.close = b.close; } } return out; };
const ema = (v, n) => { const k = 2 / (n + 1); let e = null; return v.map((x) => (e = e === null ? x : x * k + e * (1 - k))); };

function trades(raw, symbol) {
  const one = rth(raw), t10 = agg(one, 10), t60 = agg(one, 60), cost = symbol === "SPX" ? 0.5 : one[0].close * 0.00007;
  const days = [...new Set(one.map((b) => b.d))], dayInfo = new Map();
  days.forEach((d, i) => { const x = one.filter((b) => b.d === d), p = i ? one.filter((b) => b.d === days[i - 1]) : null; dayInfo.set(d, { open: x[0].open, pdc: p ? p.at(-1).close : null }); });
  const all = [];
  for (const [tf, rev] of [[1, 3], [3, 2]]) {
    const B = tf === 1 ? one : agg(one, tf), cl = B.map((b) => b.close), e8 = ema(cl, 8), e13 = ema(cl, 13), e21 = ema(cl, 21), e48 = ema(cl, 48);
    const atr = []; let a = B[0].high - B[0].low; B.forEach((b, i) => { if (i) a += (Math.max(b.high - b.low, Math.abs(b.high - cl[i - 1]), Math.abs(b.low - cl[i - 1])) - a) / 14; atr.push(a); });
    const osc = ema(cl.map((c, i) => ((c - e21[i]) / (3 * atr[i])) * 100), 3);
    const seen = new Set(), res = []; let pos = null, day = null, nDay = 0, lastDir = 0, lastLoss = false;
    const close = (px) => { const pts = (px - pos.entry) * pos.dir - cost; res.push({ ...pos.f, tf, symbol, d: pos.d, R: pts / pos.risk }); lastLoss = pts <= 0; pos = null; };
    for (let i = 100; i < B.length; i++) {
      const b = B[i];
      if (b.d !== day) { day = b.d; nDay = 0; }
      if (pos) { if (pos.dir > 0 ? b.low <= pos.stop : b.high >= pos.stop) close(pos.stop); else if (b.d !== pos.d) close(B[i - 1].close); else if (b.m + tf >= 955) close(b.close); }
      const win = B.slice(Math.max(0, i - 399), i + 1), off = i + 1 - win.length, x = reversalBubbles(win, rev).at(-1); if (!x) continue;
      const key = (x.call ? "C" : "P") + B[x.pivot + off].datetime; if (seen.has(key)) continue; seen.add(key);
      if (x.i + off < i - 1) continue;
      const dir = x.call ? 1 : -1;
      if (pos && pos.dir !== dir) close(b.close);
      if (pos || b.m < 576 || b.m + tf >= 940 || bubbleTrend(t10, t60, b.datetime) !== dir) continue;
      const stop = win[x.pivot][x.call ? "low" : "high"] - dir * (symbol === "SPX" ? 0.5 : b.close * 0.00007), risk = (b.close - stop) * dir;
      if (!(risk > b.close * 0.00013)) continue;
      const p = x.pivot + off, I = dayInfo.get(b.d), stacked = dir > 0 ? e8[i] > e13[i] && e13[i] > e21[i] && e21[i] > e48[i] : e8[i] < e13[i] && e13[i] < e21[i] && e21[i] < e48[i];
      const lastDay = B.slice(Math.max(0, i - 400), i + 1).filter((q) => q.d === b.d);
      const f = {
        before1130: b.m < 690, after1200: b.m >= 720, after1400: b.m >= 840,
        stacked, mixed: !stacked,
        candleAgrees: (b.close - b.open) * dir > 0,
        closeBeyond8: (b.close - e8[i]) * dir > 0,
        with48: (b.close - e48[i]) * dir > 0,
        pullbackTo21: (dir > 0 ? Math.min(...B.slice(p - 1, p + 2).map((q) => q.low)) - e21[p] : e21[p] - Math.max(...B.slice(p - 1, p + 2).map((q) => q.high))) <= 0.25 * atr[p],
        ema48Rising: (e48[i] - e48[i - 10]) * dir > 0,
        phaseWasStretched: dir > 0 ? Math.min(...osc.slice(p - 3, p + 1)) <= -61.8 : Math.max(...osc.slice(p - 3, p + 1)) >= 61.8,
        phaseTurning: (osc[i] - osc[i - 1]) * dir > 0,
        daySide: (b.close - I.open) * dir > 0,
        prevCloseSide: I.pdc != null && (b.close - I.pdc) * dir > 0,
        newDayExtremeTurn: dir > 0 ? B[p].low <= Math.min(...lastDay.map((q) => q.low)) : B[p].high >= Math.max(...lastDay.map((q) => q.high)),
        smallStop: risk <= 1.5 * atr[i], bigStop: risk > 2.5 * atr[i],
        firstTwoOfDay: nDay < 2,
        afterLoss: lastLoss,
      };
      nDay++;
      pos = { dir, entry: b.close, stop, risk, d: b.d, f };
    }
    all.push(...res);
  }
  return all;
}
const S = trades(spx, "SPX"), O = others.flatMap(([s, d]) => trades(d, s));
const ds = [...new Set(S.map((x) => x.d))].sort(), mid = ds[Math.floor(ds.length / 2)];
const st = (r) => { const n = r.length, w = r.filter((x) => x.R > 0).length, R = r.reduce((s, x) => s + x.R, 0); return `${String(n).padStart(4)} ${String(n ? Math.round((100 * w) / n) : 0).padStart(3)}% ${(n ? R / n : 0).toFixed(2).padStart(5)}R`; };
for (const tf of [1, 3]) {
  const old = S.filter((x) => x.tf === tf && x.d < mid), nu = S.filter((x) => x.tf === tf && x.d >= mid), oth = O.filter((x) => x.tf === tf);
  console.log(`\n===== ${tf}m =====   (trades, win%, average)\n${"".padEnd(22)}SPX older          SPX newer          9 other symbols`);
  console.log("ALL bubbles".padEnd(22) + [old, nu, oth].map(st).join("  |  "));
  for (const k of Object.keys(S[0]).filter((k) => !["tf", "symbol", "d", "R"].includes(k))) for (const v of [true, false]) {
    const g = [old, nu, oth].map((r) => r.filter((x) => x[k] === v));
    const avg = (r) => (r.length ? r.reduce((s, x) => s + x.R, 0) / r.length : -9);
    const better = g.every((r, i) => avg(r) > avg([old, nu, oth][i]) + 0.03) && g[0].length >= 8 && g[1].length >= 8;
    if (better) console.log(`${(v ? "" : "NOT ") + k}`.padEnd(22) + g.map(st).join("  |  "));
  }
}
fs.writeFileSync("../data/bubble_trades.json", JSON.stringify({ S, O, mid }));
