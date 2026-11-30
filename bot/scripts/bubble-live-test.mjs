// C / P reversal bubbles traded the way a live bot sees them (no hindsight), SPX points.   node scripts/bubble-live-test.mjs
// FIRST = buy on the bar the bubble first shows (it can vanish). CONFIRMED = buy only once price has moved far enough that it stays.
// Calls on C, puts on P, only with the 10m + 1h trend. Out: stop past the turn, the opposite bubble, or 3:55. Cost 0.5 pt a trade.
import fs from "fs";
import { reversalBubbles, bubbleTrend } from "../src/bubbles.js";
const L = fs.readFileSync("../data/spx_1m.csv", "utf8").trim().split(/\r?\n/), k = L[0].split(",");
const one = L.slice(1).map((l) => { const o = Object.fromEntries(l.split(",").map((v, i) => [k[i], v])); const m = +String(o.time).slice(0, 2) * 60 + +String(o.time).slice(3, 5);
  return { d: o.date, m, datetime: Date.parse(o.date + "T00:00:00Z") + m * 60000, open: +o.open, high: +o.high, low: +o.low, close: +o.close }; })
  .filter((b) => b.m >= 570 && b.m < 960).sort((a, b) => a.datetime - b.datetime);
const agg = (bars, n) => { const out = []; for (const b of bars) { const s = Math.floor((b.m - 570) / n), x = out.at(-1);
  if (!x || x.d !== b.d || x.s !== s) out.push({ ...b, s, m: 570 + s * n, datetime: b.datetime - (b.m - 570 - s * n) * 60000 }); else { x.high = Math.max(x.high, b.high); x.low = Math.min(x.low, b.low); x.close = b.close; } } return out; };
const t10 = agg(one, 10), t60 = agg(one, 60);
function run(B, tf, rev, mode, useTrend) {
  const seen = new Set(), res = []; let pos = null;
  const close = (px, why) => { res.push({ pts: (px - pos.entry) * pos.dir - 0.5, R: ((px - pos.entry) * pos.dir - 0.5) / pos.risk, why, d: pos.d }); pos = null; };
  for (let i = 100; i < B.length; i++) {
    const b = B[i];
    if (pos) { if (pos.dir > 0 ? b.low <= pos.stop : b.high >= pos.stop) close(pos.stop, "stop"); else if (b.m + tf >= 955 || b.d !== pos.d) close(b.d !== pos.d ? B[i - 1].close : b.close, "eod"); }
    const win = B.slice(Math.max(0, i - 399), i + 1), off = i + 1 - win.length;
    const bubs = reversalBubbles(win, rev).filter((x) => mode === "first" || x.confirmed);
    const x = bubs.at(-1); if (!x) continue;
    const key = (x.call ? "C" : "P") + B[x.pivot + off].datetime;
    if (seen.has(key)) continue; seen.add(key);
    if (x.i + off < i - 30) continue;   // an old one from before the test window
    const dir = x.call ? 1 : -1;
    if (pos && pos.dir !== dir) close(b.close, "opposite");
    if (pos || b.m < 575 || b.m + tf >= 940) continue;
    if (useTrend && bubbleTrend(t10, t60, b.datetime) !== dir) continue;
    const ext = win[x.pivot][x.call ? "low" : "high"], stop = ext - dir * 0.5, risk = (b.close - stop) * dir;
    if (risk < 1) continue;
    pos = { dir, entry: b.close, stop, risk, d: b.d };
  }
  return res;
}
const days = new Set(one.map((b) => b.d)).size;
const st = (r) => { const n = r.length, w = r.filter((x) => x.pts > 0).length, p = r.reduce((s, x) => s + x.pts, 0), R = r.reduce((s, x) => s + x.R, 0);
  return `trades ${String(n).padStart(4)} (${(n / days).toFixed(1)}/day)  win ${String(n ? Math.round((100 * w) / n) : 0).padStart(2)}%  SPX pts per trade ${(n ? p / n : 0).toFixed(2).padStart(5)}  avg ${(n ? R / n : 0).toFixed(2).padStart(5)}R`; };
console.log(`${days} days of 1m SPX, ${one[0].d} to ${one.at(-1).d}`);
for (const [name, B, tf, rev] of [["1m", one, 1, 3], ["3m", agg(one, 3), 3, 2]]) for (const mode of ["first", "confirmed"]) for (const tr of [true, false])
  console.log(`${name} ${mode.padEnd(9)} ${tr ? "with trend" : "all       "}  ${st(run(B, tf, rev, mode, tr))}`);
const ds = [...new Set(one.map((b) => b.d))], mid = ds[Math.floor(ds.length / 2)];
console.log(`\nOlder half vs newer half (from ${mid}), first appearance, with trend:`);
for (const [name, B, tf, rev] of [["1m", one, 1, 3], ["3m", agg(one, 3), 3, 2]]) { const r = run(B, tf, rev, "first", true), h = days;
  for (const [lab, part] of [["older", r.filter((x) => x.d < mid)], ["newer", r.filter((x) => x.d >= mid)]]) { const n = part.length, p = part.reduce((s, x) => s + x.pts, 0), R = part.reduce((s, x) => s + x.R, 0);
    console.log(`${name} ${lab}: trades ${n}  pts per trade ${(p / n).toFixed(2)}  avg ${(R / n).toFixed(2)}R`); }
  const top = [...r].sort((a, b) => b.pts - a.pts).slice(0, 5).reduce((s, x) => s + x.pts, 0), all = r.reduce((s, x) => s + x.pts, 0);
  console.log(`${name} total ${all.toFixed(0)} pts, of which the 5 best trades = ${top.toFixed(0)} pts`);
}
