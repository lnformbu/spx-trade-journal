// Signal scanner, 9:30-16:00 ET (own cron; SPX + SPY every minute, the other tickers 2 per minute in rotation):
//   (whale prints are not posted; they feed the options-flow check)
//   📈 large moves   ±1/±2 ATR from yesterday's close, or half an ATR in 15 minutes
//   🚀 momentum      fresh key-level break with VWAP, 3m Saty cloud and volume agreeing
//   🗺️ your plan     trigger crossed / failed, scenario set up, targets reached (any ticker you post a plan for)
//   ⭐ A / A+        Candlestick Bible pattern at a Saty level + 3m/10m Saty cloud + Phase Oscillator + VWAP + volume + options flow + your plan
// Posts to #signals (bot login, or a webhook if SIGNALS_WEBHOOK is set).
import { phaseCtx, et, hhmm, OPEN, CLOSE, dayLevels, scalpLevels, aggregate, ema, intradayLevels, ribbon, phaseOsc, modeLevels, cloud2021, compressionBox, volumeStack, avwap, dtrPct, dailyDate, chop, vwapCrosses, divergence } from "./levels.js";
import { etToMs } from "./time.js";
import { resolvePlan, LEVEL_NAMES } from "./plan.js";
import { patterns, atLevel } from "./patterns.js";
import { famOf } from "./learn.js";
import { reversalBubbles, bubbleTrend, bubbleScore } from "./bubbles.js";
import { keepList } from "./keep.js";
import { chartShot } from "./shot.js";
import { trackLines, lineStats, tfGroup, tfTol } from "./lines.js";
import { trendScore, pullback21, pullback8, vomy, vomyRetest13, marketPivot, pbConfluence, orbBreak, ggPullback, barAtr, atrSnap, checklist10, breakout1m, trendBreak, stepProb } from "./setups.js";

export const TICKERS = ["SPY", "$SPX", "TSLA", "MU", "META", "AVGO", "SPCX", "MSTR", "GOOGL", "AAPL"];
const show = (s) => s.replace("$", "");
const big = (s) => s === "SPY" || s === "$SPX";
const WHALE_MIN = (s) => (big(s) ? 500000 : 250000);
const FLOW_MIN = (s) => (big(s) ? 100000 : 50000);        // prints that count toward options flow
const FLOW_STRONG = (s) => (big(s) ? 1000000 : 300000);   // net premium bought in 30 min that counts as "flow agrees"
const MAX_PER_TICKER_HOUR = 4;
const r2 = (x) => Math.round(x * 100) / 100;
const money = (x) => (Math.abs(x) >= 1e6 ? "$" + (x / 1e6).toFixed(2) + "M" : "$" + Math.round(x / 1000) + "k");
const COLORS = { whale: 0x8b5cf6, big: 0xf0b429, bull: 0x2ec26b, bear: 0xf0556b, plan: 0x3b82f6, star: 0xffd700 };
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// free phone push (ntfy app) for paper trades, style takeovers, recaps and bot health; topic is a Cloudflare secret
// best families after every rule (same list as paper.js CORE)
const CORE_FAMS = new Set(["vomy", "pb8", "ckl10", "atr1", "div1m", "ggpb", "ggo", "pb21"]);
const PUSH = /^(📄|🏆|🔑|⛔|✅ Bot|🗓️|🧭)/u;
async function push(env, embed) {
  if (!env.NTFY_TOPIC || !PUSH.test(embed.title || "")) return;
  await fetch("https://ntfy.sh/", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topic: env.NTFY_TOPIC, title: String(embed.title).slice(0, 200), message: String(embed.description || "").replace(/\*\*/g, "").slice(0, 1500) || " " }) }).catch(() => {});
}
// file = { name: "chart.png", data: Uint8Array } (optional): shown as the embed's picture
export async function post(env, embed, replyTo = null, file = null, pushed = false) {
  if (!pushed) await push(env, embed);
  if (file) embed = { ...embed, image: { url: "attachment://" + file.name } };
  const payload = { embeds: [embed], ...(env.SIGNALS_WEBHOOK ? { username: "Signals" } : replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}) };
  let body = JSON.stringify(payload), type = { "Content-Type": "application/json" };
  if (file) {
    body = new FormData();
    body.append("payload_json", JSON.stringify({ ...payload, attachments: [{ id: 0, filename: file.name }] }));
    body.append("files[0]", new Blob([file.data], { type: "image/png" }), file.name);
    type = {};   // fetch sets the multipart boundary
  }
  const r = env.SIGNALS_WEBHOOK ? await fetch(env.SIGNALS_WEBHOOK, { method: "POST", headers: type, body })
    : await fetch(`https://discord.com/api/v10/channels/${env.SIGNALS_CHANNEL_ID}/messages`, {
      method: "POST", headers: { Authorization: "Bot " + env.DISCORD_BOT_TOKEN, "User-Agent": "DiscordBot (spx-bot, 1.0)", ...type }, body,
    });
  // picture refused (e.g. 403: the bot lacks "Attach Files" in the channel): the alert still goes out, as text
  if (file && !r.ok) { console.error("picture upload", r.status, await r.text().catch(() => "")); return post(env, { ...embed, image: undefined }, replyTo, null, true); }
  return r;
}

// Trade-alert card: the contract to buy is called out at the very top (embed author line), then one line with entry / stop /
// target, then the reasons. The older "Buy:", "Contract idea:", "Strike check" and "Price band" lines are dropped so the post
// never shows two different contracts; the contract shown is exactly the one the paper account buys.
function cardEmbed(a, footer) {
  const base = { title: a.title, color: a.color, footer: { text: footer } };
  const k = a.contract, tr = a.track;
  if (!k || !k.label || !tr || tr.entry == null) return { ...base, description: String(a.text || "") };
  const up = tr.dir === "bull", px = k.ask > 0 ? k.ask : k.mark;
  const label = String(k.label).replace(/(\d)([cp])(?= |$)/, (m, d, cp) => d + cp.toUpperCase());
  const tgt = tr.target != null ? tr.target : a.tps && a.tps[0] ? a.tps[0].price : null;
  const head = `${up ? "🟢" : "🔴"} BUY ${label}${px > 0 ? ` @ ~$${r2(px)}` : ""}${k.delta != null ? ` · Δ ${Math.abs(k.delta).toFixed(2)}` : ""}${a.noTrade ? " · watch only" : ""}`;
  const lvls = `📍 **Entry** ${tr.needTrigger ? `1m close ${up ? "above" : "below"} **${r2(tr.entry)}** (9 min)` : `now ~**${r2(tr.entry)}**`}`
    + ` · 🛑 **Stop** ${r2(tr.stop)} · ✅ **Target** ${tgt != null ? r2(tgt) : "—"}`;
  const drop = /^(\*\*Buy:\*\*|Contract idea:|💵 \*\*Price band|✔️ Strike check|↪️ \*\*Adjusted\*\*|\*\*Entry:\*\*)/;
  const rest = String(a.text || "").split("\n").filter((l) => !drop.test(l.trim())).join("\n").trim();
  return { ...base, author: { name: head.slice(0, 250) }, description: (lvls + (rest ? "\n\n" + rest : "")).slice(0, 4000) };
}

// ---- market-shift alerts for the second group (user 11/18: "so winning trades don't get mixed into junk") ----
// Trend mode start/end, GEX regime change, ribbon flip + conviction, early reversal. Only the ones that pass go to COPY_CHANNEL_ID
// (with a picture). Returns the reason it passed, or null.
//  - choppy (CHOP guard on) -> nothing except "trend ended"; VIX trending against -> nothing; at most 5 a day
//  - ribbon flip / early reversal: once the family has a real record (20+ scored, 3+ days) it must be +0.10R or better with 40%+ winners;
//    until then only A-context ones: nothing against it (trend, 10m phase, daily phase, VIX), before 2 PM, not a momentum chase, 1m only
//  - GEX regime: not again within 60 minutes (flips whipsaw); trend ended: only after its trend-mode post went out
const SHIFT_FAMS = new Set(["trend", "trendend", "gexflip", "conv1m", "conv3m", "rev1m"]);
export function shiftGate(a, fam, st, model, t, now) {
  if (!SHIFT_FAMS.has(fam) || a.vixAgainst) return null;
  const S = (st.shiftSent = st.shiftSent && st.shiftSent.date === t.date ? st.shiftSent : { date: t.date, n: 0, last: {} });
  if (S.n >= 5) return null;
  const chop = st.chop && Object.values(st.chop).some((x) => x && x.on && now - x.at < 6 * 3600e3);
  if (chop && fam !== "trendend") return null;
  let why = null;
  if (fam === "trend") why = "trend mode: right 72-79% of the time over the next 30-60 min in the replay";
  else if (fam === "trendend") why = S.last.trend ? "the trend-mode call posted earlier has ended" : null;
  else if (fam === "gexflip") why = !S.last.gexflip || now - S.last.gexflip > 60 * 60000 ? "dealer positioning flipped (gamma flip crossed)" : null;
  else {
    const F = model && model.fams && model.fams[fam];
    if (F && F.n >= 20 && F.days >= 3) why = F.r >= 0.1 && F.win >= 0.4 ? `proven: ${F.r >= 0 ? "+" : ""}${F.r}R, ${Math.round(F.win * 100)}% winners over ${F.n} scored signals` : null;
    else {
      const c = a.ctx || {}, against = ["trend", "phase", "phaseD"].some((k) => c[k] === "against") || c.vix === false;
      const ok = !against && t.min < 840 && fam !== "conv3m" && !/MOMENTUM/.test(a.title || "");
      why = ok ? `A-context: nothing against it (trend, 10m + daily phase, VIX), before 2 PM (record still building: ${F ? F.n : 0} scored)` : null;
    }
  }
  if (why) { S.n++; S.last[fam] = now; }
  return why;
}

// copy of an alert to a second channel (COPY_CHANNEL_ID); never a reply, failures don't affect the main post
export async function postCopy(env, embed, file = null) {
  if (!env.COPY_CHANNEL_ID || !env.DISCORD_BOT_TOKEN) return null;
  let body = JSON.stringify({ embeds: [embed] }), type = { "Content-Type": "application/json" };
  if (file) {
    body = new FormData();
    body.append("payload_json", JSON.stringify({ embeds: [{ ...embed, image: { url: "attachment://" + file.name } }], attachments: [{ id: 0, filename: file.name }] }));
    body.append("files[0]", new Blob([file.data], { type: "image/png" }), file.name);
    type = {};
  }
  const r = await fetch(`https://discord.com/api/v10/channels/${env.COPY_CHANNEL_ID}/messages`, {
    method: "POST", headers: { Authorization: "Bot " + env.DISCORD_BOT_TOKEN, "User-Agent": "DiscordBot (spx-bot, 1.0)", ...type }, body,
  }).catch(() => null);
  if (file && r && !r.ok) return postCopy(env, embed, null);   // no Attach Files permission there: text only
  return r;
}

function contracts(chain) {
  const out = [];
  for (const map of [chain.callExpDateMap, chain.putExpDateMap]) {
    for (const exp in map || {}) for (const k in map[exp]) for (const o of map[exp][k]) out.push({ ...o, exp: exp.split(":")[0] });
  }
  return out;
}
const fmtC = (o) => `${o.strikePrice}${o.putCall === "CALL" ? "c" : "p"} ${o.exp.slice(5)} ~ $${r2(o.mark)}`;
// contract idea: nearest expiry, delta closest to 0.40 in the trade's direction
function ideaO(list, dir, target = 0.4) {
  const side = list.filter((o) => o.putCall === (dir === "bull" ? "CALL" : "PUT") && o.mark > 0 && o.delta != null);
  if (!side.length) return null;
  const exp = side.map((o) => o.exp).sort()[0];
  return side.filter((o) => o.exp === exp).sort((a, b) => Math.abs(Math.abs(a.delta) - target) - Math.abs(Math.abs(b.delta) - target))[0] || null;
}
function idea(list, dir, target = 0.4) {
  const best = ideaO(list, dir, target);
  return best ? `${fmtC(best)} (Δ ${Math.abs(best.delta).toFixed(2)})` : null;
}
// Contracts follow price: a posted contract whose delta has drifted outside 0.30-0.65 (price ran away from it, or through it)
// is swapped for the same-expiry strike nearest delta 0.45. The post says what changed; the paper trade uses the new one.
async function adjustContract(c, dir, getList) {
  if (!c || c.delta == null) return { c, note: "" };
  const d = Math.abs(c.delta);
  if (d >= 0.3 && d <= 0.65) return { c, note: "" };
  const list = await getList();
  const o = ideaO(list, dir, 0.45);
  if (!o || o.symbol === c.symbol) return { c, note: "" };
  const root = String(o.symbol).split(" ")[0].replace(/^SPXW$/, "SPX");
  const n = cobj(o, root === "SPX" ? "$SPX" : root);
  return { c: n, note: `\n↪️ **Adjusted** to ${n.label} ~ $${r2(o.mark)} (Δ ${Math.abs(o.delta).toFixed(2)}): price moved, ${c.label} is now Δ ${d.toFixed(2)}` };
}
// PRICE BAND (user 2026-11-16): SPX alert contracts should cost about $5-9 (wrangler.toml CONTRACT_BAND = "5-9"), so many
// plays fit in a day. Outside the band -> same expiry, same side, the strike whose ask is closest to the middle of the band,
// never past +/-1 ATR (a strike SPX rarely reaches). Returns the new chain row, or null when the contract is fine / nothing fits.
function priceBand(list, c, dir, band, atrLimit) {
  if (!c || !band || !(c.ask > 0) || (c.ask >= band[0] && c.ask <= band[1])) return null;
  const cur = list.find((o) => o.symbol === c.symbol);
  if (!cur) return null;
  const bull = dir === "bull", mid = (band[0] + band[1]) / 2;
  const pool = list.filter((o) => o.exp === cur.exp && o.putCall === cur.putCall && o.bid > 0 && o.ask >= band[0] && o.ask <= band[1]
    && (atrLimit == null || (bull ? o.strikePrice <= atrLimit : o.strikePrice >= atrLimit)));
  const best = pool.sort((a, b) => Math.abs(a.ask - mid) - Math.abs(b.ask - mid))[0];
  if (best) return best;
  // nothing priced in the band inside the limit (e.g. a trend day already near -1 ATR): the cheapest strike that IS inside
  // the limit and still above the band floor, when it's cheaper than the signal's contract
  if (c.ask > band[1]) {
    const near = list.filter((o) => o.exp === cur.exp && o.putCall === cur.putCall && o.bid > 0 && o.ask >= band[0] && o.ask < c.ask
      && (atrLimit == null || (bull ? o.strikePrice <= atrLimit : o.strikePrice >= atrLimit))).sort((a, b) => a.ask - b.ask)[0];
    return near || null;
  }
  return null;
}
// the contract a signal shows, in a form the paper trader can buy
const cobj = (o, sym) => (o ? { symbol: o.symbol, label: `${show(sym)} ${o.strikePrice}${o.putCall === "CALL" ? "c" : "p"} ${o.exp.slice(5)}`, bid: o.bid, ask: o.ask, mark: o.mark, delta: o.delta } : null);
// your posted contract (nearest expiry with that strike)
function posted(list, strike, type) {
  return list.filter((o) => o.putCall === type && Math.abs(o.strikePrice - strike) < 0.01).sort((a, b) => (a.exp < b.exp ? -1 : 1))[0] || null;
}
// SPX 0DTE contract quote, for SPX|SPY plans (strikes are SPX, prices tracked on SPY)
async function spxContract(schwab, token, date, strike, type) {
  const sym = `SPXW  ${date.slice(2).replace(/-/g, "")}${type === "CALL" ? "C" : "P"}${String(Math.round(strike * 1000)).padStart(8, "0")}`;
  const q = await schwab(token, "/marketdata/v1/quotes?fields=quote&symbols=" + encodeURIComponent(sym)).catch(() => ({}));
  const x = q[sym] && q[sym].quote;
  const label = `SPX ${strike}${type === "CALL" ? "c" : "p"} 0DTE`;
  return x ? { text: `${label} ~ ${r2(x.mark ?? x.lastPrice)}`, c: { symbol: sym, label, bid: x.bidPrice, ask: x.askPrice, mark: x.mark ?? x.lastPrice, delta: x.delta } } : { text: label, c: null };
}

// A signal wins when price reaches its target before its stop (no target = 2R). A bar touching both counts as the stop.
// A+/A setups must first trigger (1m beyond the signal candle) within 9 minutes. Still open after 60 minutes or at 15:55 = closed at the last price.

// ---- take-profit ladder: the trade's own target, then the next real levels in its path (ATR levels, your thesis,
// quarterly levels, 21/200 EMAs, HOD/LOD). TP1 sell ½ and move the stop to entry, TP2 sell ¼, the runner rides to TP3.
// Levels are zones, not exact prices: your thesis levels count within ±USER_ZONE SPX points (7730 → a bounce at 7728 counts);
// take-profits sit slightly in front of the level so a near miss still fills.
export const USER_ZONE = 5;
export let FRONT = 0;   // bot levels: replay showed front-running them by 0.01 ATR cost 0.015R (core 0.473 → 0.458R)
export const setFront = (x) => { FRONT = x; };
export function tpLadder(dir, entry, stop, target, levels, A) {
  const bull = dir === "bull", R = Math.abs(entry - stop);
  if (!(R > 0) || !A) return null;
  const ahead = (v) => (bull ? v - entry : entry - v);
  const minGap = Math.max(R * 0.5, A * 0.03);
  const front = (v, z) => (bull ? v - (z ? z * 0.4 : A * FRONT) : v + (z ? z * 0.4 : A * FRONT));
  const cands = levels.filter(([, v]) => v != null && isFinite(v)).map(([n, v, z]) => [n, front(v, z)]).filter(([, v]) => ahead(v) >= minGap).sort((x, y) => ahead(x[1]) - ahead(y[1]));
  const uniq = [];
  for (const c of cands) if (!uniq.length || ahead(c[1]) - ahead(uniq[uniq.length - 1][1]) >= A * 0.05) uniq.push(c);
  let first = target != null && ahead(target) >= minGap ? ["signal target", target] : uniq.shift();
  if (!first) first = ["2R", bull ? entry + 2 * R : entry - 2 * R];
  const rest = uniq.filter(([, v]) => ahead(v) >= ahead(first[1]) + A * 0.05);
  const tp2 = rest[0] || ["3R", bull ? entry + 3 * R : entry - 3 * R], tp3 = rest[1] || null;
  const rr = (v) => r2(ahead(v) / R);
  return [first, tp2, tp3].filter(Boolean).map(([name, v]) => ({ name, price: r2(v), R: rr(v) }));
}
const tpText = (tps) => tps.map((x, i) => `${i === 0 ? "TP1" : i === 1 ? "TP2" : "Runner"} **${x.price}** (${x.name}, ${x.R}R)${i === 0 ? " sell ½" : i === 1 ? " sell ¼" : ""}`).join(" · ");

// follow-ups for a posted SPX trade: triggered, TP1 / TP2 / runner hits, stop, back to entry, not working, 3:55 close
export function manageTrades(st, sym, rth, now, t, ema21) {
  const out = [];
  for (const m of (st.mgmt || []).filter((x) => x.sym === sym && x.stage !== "done")) {
    const bull = m.dir === "bull", tps = m.tps;
    const say = (title, text, color) => out.push({ replyTo: m.mid, title: `${title} · ${m.title.replace(/^⭐ /, "").slice(0, 70)}`, text, color });
    const bars = rth.filter((c) => c.datetime > (m.last || m.at - 59000));
    if (bars.length) m.last = bars[bars.length - 1].datetime;
    if (m.stage === "wait") {
      const hit = bars.find((c) => (bull ? c.close > m.entry : c.close < m.entry));
      if (hit) {
        m.stage = "open"; m.enteredAt = hit.datetime;
        say("▶️ TRIGGERED", `SPX closed ${bull ? "above" : "below"} the entry ${m.entry}: the trade is on. Stop ${m.stop}.\n**Take profits:** ${tpText(tps)}\nAfter TP1, move the stop to the entry ${m.entry}.`, 0x3b82f6);
      } else if (now - m.at > 9 * 60000) { m.stage = "done"; continue; }
      else continue;
    }
    for (const c of bars.filter((c) => c.datetime >= (m.enteredAt || 0))) {
      const reached = (v) => (bull ? c.high >= v : c.low <= v);
      const against = (v) => (bull ? c.low <= v : c.high >= v);
      if (!m.hit1 && against(m.stop)) { m.stage = "done"; say("🛑 STOP HIT", `SPX touched the stop ${m.stop}: out of the trade.`, 0xf0556b); break; }
      if (!m.hit1 && reached(tps[0].price)) {
        m.hit1 = c.datetime;
        say("💰 TP1 HIT", `SPX reached ${tps[0].price} (${tps[0].name}). **Sell about half** and move the stop to the entry ${m.entry} (risk-free now).\nNext: ${tps.slice(1).map((x) => `${x.price} (${x.name})`).join(", ") || "trail the rest"}.`, 0x2ec26b);
        continue;
      }
      if (m.hit1 && !m.hit2 && c.datetime > m.hit1 && against(m.entry)) {
        m.stage = "done"; say("↩️ BACK TO ENTRY", `After TP1, SPX came back to the entry ${m.entry}: close the rest at breakeven. The trade still paid on the first half.`, 0xffd700); break;
      }
      if (m.hit1 && !m.hit2 && tps[1] && reached(tps[1].price)) {
        m.hit2 = c.datetime;
        say("💰 TP2 HIT", `SPX reached ${tps[1].price} (${tps[1].name}). **Sell another quarter.**${tps[2] ? ` Let the last quarter run toward ${tps[2].price} (${tps[2].name}), trailing it under the 3m 21 EMA.` : " Trail the last quarter under the 3m 21 EMA."}`, 0x2ec26b);
        if (!tps[2]) m.trail = true;
        continue;
      }
      if (m.hit2 && tps[2] && reached(tps[2].price)) { m.stage = "done"; say("🏁 RUNNER TARGET HIT", `SPX reached ${tps[2].price} (${tps[2].name}): close the runner. Full plan completed.`, 0x2ec26b); break; }
    }
    if (m.stage === "done") continue;
    const c0 = rth.length ? rth[rth.length - 1].close : null;
    if (m.hit2 && ema21 != null && c0 != null && (bull ? c0 < ema21 : c0 > ema21)) { m.stage = "done"; say("🏁 RUNNER OUT", `SPX closed ${bull ? "below" : "above"} the 3m 21 EMA ${r2(ema21)}: close the runner, lock in the trade.`, 0xffd700); continue; }
    if (m.stage === "open" && !m.hit1 && now - (m.enteredAt || m.at) > 60 * 60000) { m.stage = "done"; say("⏳ NOT WORKING", `60 minutes in and no TP1 (${tps[0].price}). Most winners pay well before this: consider closing.`, 0x9aa0a6); continue; }
    if (t.min >= 955) { m.stage = "done"; say("⏰ 3:55 CLOSE", `0DTE: close whatever is left before 3:59.`, 0x9aa0a6); }
  }
  st.mgmt = (st.mgmt || []).filter((x) => x.stage !== "done" || now - x.at < 6 * 3600e3).slice(-60);
  return out;
}

export function resolveTracks(st, sym, rth, now, t) {
  const out = [];
  for (const tr of (st.track || []).filter((x) => x.sym === sym && !x.done)) {
    const risk = Math.abs(tr.entry - tr.stop);
    if (!(risk > 0)) { tr.done = true; continue; }
    const bull = tr.dir === "bull";
    const target = tr.target != null && (bull ? tr.target > tr.entry : tr.target < tr.entry) ? tr.target : bull ? tr.entry + 2 * risk : tr.entry - 2 * risk;
    let entered = tr.needTrigger ? null : tr.at, res = null, mfe = 0, mae = 0;
    for (const c of rth) {
      if (c.datetime + 60000 <= tr.at) continue;
      if (!entered) {
        if (c.datetime > tr.at + 9 * 60000) { res = { outcome: "not triggered", R: null }; break; }
        if (bull ? c.high >= tr.entry : c.low <= tr.entry) entered = c.datetime; else continue;
      }
      mfe = Math.max(mfe, bull ? c.high - tr.entry : tr.entry - c.low);
      mae = Math.max(mae, bull ? tr.entry - c.low : c.high - tr.entry);
      if (bull ? c.low <= tr.stop : c.high >= tr.stop) { res = { outcome: "stop", R: -1 }; break; }
      if (bull ? c.high >= target : c.low <= target) { res = { outcome: "target", R: Math.abs(target - tr.entry) / risk }; break; }
    }
    const last = rth[rth.length - 1];
    if (entered && !tr.enteredAt) tr.enteredAt = entered;
    if (!res && entered && last && (now - tr.at > 60 * 60000 || t.min >= CLOSE - 5)) res = { outcome: "time", R: ((bull ? 1 : -1) * (last.close - tr.entry)) / risk };
    if (!res && !entered && now - tr.at > 10 * 60000) res = { outcome: "not triggered", R: null };
    if (res) {
      tr.done = true;
      out.push({ ...tr, target, outcome: res.outcome, R: res.R == null ? null : r2(res.R), mfeR: r2(mfe / risk), maeR: r2(mae / risk) });
    }
  }
  st.track = (st.track || []).filter((x) => !x.done);
  return out;
}

export const MAG7 = ["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "TSLA"];
export async function runSignals(env, deps, { force = false, dry = false, half = null } = {}) {
  const { schwabToken, schwab, history, readJSON, writeJSON, plansByTicker } = deps;
  const now = Date.now();
  const t = et(now);
  if (!force && (t.wd === "Sat" || t.wd === "Sun" || t.min < OPEN || t.min > CLOSE)) return { skipped: "market closed" };
  const key = "sig:day:" + t.date;
  const mgmtMsgs = [];
  const st = (await readJSON(env, key)) || { date: t.date, alerts: [], fired: {}, vol: {}, daily: {}, flow: {}, planSt: {} };
  st.flow = st.flow || {}; st.planSt = st.planSt || {};
  const minuteNo = Math.floor(now / 60000);
  // SPX / SPY FOCUS: both every minute (the 1m scalps need it); the other tickers rotate 2 per run, so each is still scanned
  // every few minutes and keeps posting (Cloudflare's free plan allows 50 data calls per run)
  const others = TICKERS.filter((s) => s !== "$SPX" && s !== "SPY");
  const slot = (half ?? minuteNo) % Math.ceil(others.length / 2);
  const group = ["$SPX", "SPY", ...others.slice(slot * 2, slot * 2 + 2)];
  const token = await schwabToken(env);
  const quotes = await schwab(token, "/marketdata/v1/quotes?fields=quote&symbols=" + [...new Set([...group, "SPY", "$SPX", ...MAG7])].map(encodeURIComponent).join(","));
  // Mag 7 breadth (about a third of the S&P 500): how many are above today's open, and their average % move since the open
  const m7 = MAG7.map((s) => quotes[s] && quotes[s].quote).filter((q) => q && q.openPrice > 0 && q.lastPrice > 0);
  st.mag7 = m7.length >= 5 ? { up: m7.filter((q) => q.lastPrice > q.openPrice).length, n: m7.length,
    avg: r2((m7.reduce((s, q) => s + q.lastPrice / q.openPrice - 1, 0) / m7.length) * 100), at: now } : st.mag7;
  // a trade's side vs the Mag 7: "with" = 5+ of 7 moving its way, "against" = 5+ the other way, else "mixed"
  const mag7Side = (dir) => {
    const M = st.mag7;
    if (!M || now - M.at > 5 * 60000 || !dir) return null;
    const mine = dir === "bull" ? M.up : M.n - M.up;
    return mine >= 5 ? "with" : M.n - mine >= 5 ? "against" : "mixed";
  };
  const ratio = quotes.SPY && quotes.$SPX ? quotes.$SPX.quote.lastPrice / quotes.SPY.quote.lastPrice : null;

  // today's plans from the plan channel (+ a plan pasted in the journal)
  const pl = (await readJSON(env, "bot:plans:" + t.date)) || { posts: [] };
  const pasted = await readJSON(env, "bot:plan-raw:" + t.date);
  const posts = [...pl.posts, ...(pasted ? [{ source: "journal", raw: pasted.text, at: pasted.at }] : [])].sort((a, b) => a.at - b.at);
  const refs = Object.fromEntries(Object.entries(quotes).map(([s, v]) => [s, v.quote && v.quote.lastPrice]));
  const plans = plansByTicker(posts, refs);

  const found = [];
  const errors = [];
  const paperModel = (await readJSON(env, "paper:model")) || {}, paperStyle = paperModel.style || null;
  // your weekly bigger-picture thesis (key levels + scenarios), saved from #spx-training
  const thesis = await readJSON(env, "bot:thesis");
  // levels you draw on the journal's chart (Bot desk): [{ price, label, at }], treated like your thesis levels (zone USER_ZONE)
  const myLevels = ((await readJSON(env, "bot:mylevels")) || {}).items || [];
  let linesLog = myLevels.length ? (((await readJSON(env, "lines:log")) || {}).items || []) : [];
  const resolved = [];

  // ---- VIX on 10m (inverse of SPX): cloud, oscillator, last two 10m closes; refreshed every 10 minutes ----
  try {
    if (!st.vix10 || t.min % 10 < 2 || force) {
      const v5 = await history(token, { symbol: "$VIX", frequencyType: "minute", frequency: "5", startDate: String(now - 5 * 864e5), endDate: String(now) });
      const v10 = aggregate(v5, 10).filter((b) => b.datetime + 600000 <= now);
      const o = phaseOsc(v10);
      st.vix10 = v10.length > 1 ? { rib: ribbon(v10), osc: o && { ...o, _track: undefined, _osc: undefined }, last: v10.at(-1).close, prev: v10.at(-2).close, at: now } : st.vix10;
    }
    const vkey = plans.SPY && plans.SPY.plan.vixKey;
    const V = st.vix10;
    if (V && vkey != null && ((V.prev <= vkey && V.last > vkey) || (V.prev >= vkey && V.last < vkey))) {
      const up = V.last > vkey;
      found.push({
        kind: "plan", sym: "$VIX", key: `vixkey:${vkey}:${up}:${Math.floor(now / 600000)}`, once: true, color: up ? COLORS.bear : COLORS.bull,
        title: `📉 VIX crossed your key ${vkey} ${up ? "↑ (bearish for SPX)" : "↓ (bullish for SPX)"}`,
        text: `VIX 10m close ${V.last} (was ${V.prev}). VIX 10m cloud ${V.rib ? V.rib.state : "—"}, phase ${V.osc ? V.osc.value : "—"}.`,
      });
    }
  } catch (e) { errors.push("VIX: " + e.message); }
  // VIX agrees with a direction when it moves the other way (inverse of the market)
  const vixAgrees = (dir) => {
    const V = st.vix10;
    if (!V) return null;
    const falling = (V.rib && V.rib.state === "bearish") || V.last < V.prev;
    const rising = (V.rib && V.rib.state === "bullish") || V.last > V.prev;
    return dir === "bull" ? falling && !(V.rib && V.rib.state === "bullish") : rising && !(V.rib && V.rib.state === "bearish");
  };
  // VIX direction on 10m (VIX moves opposite SPX): "falling" supports SPX calls, "rising" supports SPX puts
  const vixState = () => {
    const V = st.vix10;
    if (!V) return null;
    const rb = V.rib && V.rib.state;
    if ((rb === "bearish" && V.last <= V.prev) || (rb !== "bullish" && V.last < V.prev)) return "falling";
    if ((rb === "bullish" && V.last >= V.prev) || (rb !== "bearish" && V.last > V.prev)) return "rising";
    return "mixed";
  };
  st.chop = st.chop || {};
  const G = await readJSON(env, "greeks:spx");
  const GX = G && G.date === t.date ? G : null;
  // dealer gamma regime at a price: "+" (long gamma, moves dampened) / "-" (short gamma, moves amplified) / null
  const gexReg = (px) => (!GX ? null : GX.flip != null ? (px >= GX.flip ? "+" : "-") : GX.totals && GX.totals.gex ? (GX.totals.gex > 0 ? "+" : "-") : null);

  for (const sym of group) {
    try {
      const q = quotes[sym] && quotes[sym].quote;
      if (!q) continue;
      const price = q.lastPrice;
      if (!st.daily[sym] || st.daily[sym].ema21w === undefined || st.daily[sym].oscD === undefined || st.daily[sym].multiday === undefined || st.daily[sym].dcl === undefined) {
        const d = await history(token, { symbol: sym, periodType: "year", period: "3", frequencyType: "daily", frequency: "1", needExtendedHoursData: "false" });
        const dl = dayLevels(d, t.date);
        const mo = await history(token, { symbol: sym, periodType: "year", period: "20", frequencyType: "monthly", frequency: "1", needExtendedHoursData: "false" });
        // your Saty setups (11/16): Multiday = 1h ETH with WEEKLY ATR levels, Long-term = W with YEARLY levels, Big picture = M
        const groupBy = (bars, keyOf) => { const out = []; for (const c of bars) { const k = keyOf(c), x = out.at(-1);
          if (!x || x.k !== k) out.push({ k, open: c.open, high: c.high, low: c.low, close: c.close, datetime: c.datetime });
          else { x.high = Math.max(x.high, c.high); x.low = Math.min(x.low, c.low); x.close = c.close; } } return out; };
        const weekOf = (c) => { const dt = new Date(Date.parse(dailyDate(c))); dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7)); return dt.toISOString().slice(0, 10); };
        const dPast = d.filter((c) => dailyDate(c) < t.date), weeks = groupBy(dPast, weekOf), curWeek = weekOf({ datetime: Date.parse(t.date + "T12:00:00Z") });
        const years = groupBy(mo, (c) => dailyDate(c).slice(0, 4)), monthsPast = mo.filter((c) => dailyDate(c).slice(0, 7) < t.date.slice(0, 7));
        const oscOf = (bars) => { const o = bars.length >= 30 ? phaseOsc(bars) : null; return o ? { value: o.value, compression: o.compression, zone: o.zone } : null; };
        const ribOf = (bars) => { const r = bars.length >= 21 ? ribbon(bars) : null; return r ? r.state : null; };
        st.daily[sym] = dl && {
          ...dl,
          // official closes of the last 20 days (the Scalp mode's afternoon periods close here)
          dcl: Object.fromEntries(d.filter((c) => dailyDate(c) < t.date).slice(-20).map((c) => [dailyDate(c), c.close])),
          multiday: modeLevels(weeks.filter((w) => w.k < curWeek)),
          longterm: modeLevels(years.filter((y) => y.k < t.date.slice(0, 4))),
          bigW: { rib: ribOf(weeks), osc: oscOf(weeks) },
          bigM: { rib: ribOf(monthsPast), osc: oscOf(monthsPast) },
          cloudD: cloud2021(d.filter((c) => dailyDate(c) < t.date)),
          swing: modeLevels(mo.filter((c) => dailyDate(c).slice(0, 7) < t.date.slice(0, 7))),
          // daily 21 EMA (swing pullback zone)
          ema21d: (() => { const cl = d.filter((c) => dailyDate(c) < t.date).map((c) => c.close); return cl.length > 21 ? Math.round(ema(cl, 21).at(-1) * 100) / 100 : null; })(),
          // bigger picture (your weekly analysis): Position = quarterly ATR levels, daily 200 EMA, weekly 21 EMA
          position: (() => {
            const qs = [];
            for (const c of mo) { const dd = dailyDate(c), q = dd.slice(0, 4) + "Q" + (Math.floor((+dd.slice(5, 7) - 1) / 3) + 1), x = qs.at(-1);
              if (!x || x.q !== q) qs.push({ q, open: c.open, high: c.high, low: c.low, close: c.close, datetime: c.datetime });
              else { x.high = Math.max(x.high, c.high); x.low = Math.min(x.low, c.low); x.close = c.close; } }
            const cur = t.date.slice(0, 4) + "Q" + (Math.floor((+t.date.slice(5, 7) - 1) / 3) + 1);
            return modeLevels(qs.filter((x) => x.q < cur));
          })(),
          // Saty "Time Warp": the DAILY Phase Oscillator (through yesterday) as the bigger-picture momentum for intraday trades
          oscD: (() => { const o = phaseOsc(d.filter((c) => dailyDate(c) < t.date)); return o ? { value: o.value, compression: o.compression, zone: o.zone } : null; })(),
          ema200d: (() => { const cl = d.filter((c) => dailyDate(c) < t.date).map((c) => c.close); return cl.length > 200 ? Math.round(ema(cl, 200).at(-1) * 100) / 100 : null; })(),
          ema21w: (() => { const wk = []; for (const c of d.filter((c) => dailyDate(c) < t.date)) { const dt = new Date(Date.parse(dailyDate(c))), mon = new Date(dt); mon.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7)); const k = mon.toISOString().slice(0, 10), x = wk.at(-1); if (!x || x.k !== k) wk.push({ k, close: c.close }); else x.close = c.close; } return wk.length > 21 ? Math.round(ema(wk.map((x) => x.close), 21).at(-1) * 100) / 100 : null; })(),
        };
      }
      const D = st.daily[sym];
      if (!D) continue;
      const lv = D.atrLevels;

      // ---- options chain: whales + options flow ----
      const toDate = big(sym) ? t.date : isoDay(now + 8 * 864e5);
      const chain = await schwab(token, `/marketdata/v1/chains?symbol=${encodeURIComponent(sym)}&strikeCount=${sym === "$SPX" ? 40 : 16}&fromDate=${t.date}&toDate=${toDate}`);
      const list = contracts(chain);
      // the chain to re-pick a drifted contract from (SPX 0DTE for SPX contracts, fetched only when needed)
      const spxLists = {};
      const listFor = async (c, dir) => {
        const root = String(c.symbol).split(" ")[0];
        if ((root === "SPXW" || root === "SPX") && sym !== "$SPX") {
          return (spxLists[dir] = spxLists[dir] || contracts(await schwab(token, `/marketdata/v1/chains?symbol=%24SPX&contractType=${dir === "bull" ? "CALL" : "PUT"}&strikeCount=30&fromDate=${t.date}&toDate=${t.date}`).catch(() => ({}))));
        }
        return list;
      };
      const prev = st.vol[sym];
      const cur = {};
      const flow = (st.flow[sym] || []).filter((f) => now - f.at < 60 * 60000);
      for (const o of list) {
        cur[o.symbol] = o.totalVolume;
        if (!prev || prev[o.symbol] == null) continue;
        const dv = o.totalVolume - prev[o.symbol];
        const px = o.last || o.mark;
        const prem = dv * px * 100;
        if (dv <= 0 || prem < FLOW_MIN(sym)) continue;
        const spread = o.ask - o.bid;
        const atAsk = spread > 0 && px >= o.ask - spread * 0.25, atBid = spread > 0 && px <= o.bid + spread * 0.25;
        // bought calls / sold puts = bullish; bought puts / sold calls = bearish
        const dir = atAsk ? (o.putCall === "CALL" ? "bull" : "bear") : atBid ? (o.putCall === "CALL" ? "bear" : "bull") : null;
        if (dir) flow.push({ at: now, dir, prem: Math.round(prem) });
        // whale prints are no longer posted; their premium is already in the options-flow total above (A/A+ scores use it)
      }
      st.vol[sym] = cur;
      st.flow[sym] = flow;
      const net30 = flow.filter((f) => now - f.at < 30 * 60000).reduce((s, f) => s + (f.dir === "bull" ? f.prem : -f.prem), 0);

      // ---- 1-minute bars today ----
      const m1 = await history(token, { symbol: sym, frequencyType: "minute", frequency: "1", startDate: String(now - (t.min + 1) * 60000 - (sym === "$SPX" ? 6 * 864e5 : 0)), endDate: String(now) });
      const done = m1.filter((c) => c.datetime + 60000 <= now);
      const rows = done.map((c) => ({ ...c, t: et(c.datetime) })).filter((c) => c.t.date === t.date);
      const rth = rows.filter((c) => c.t.min >= OPEN && c.t.min < CLOSE);
      // today's SPX 1-minute bars for the journal's chart: [unix seconds, open, high, low, close]
      if (sym === "$SPX") st.spx1m = rth.map((c) => [Math.round(c.datetime / 1000), r2(c.open), r2(c.high), r2(c.low), r2(c.close)]);
      // live market structure for the paper account's exits: the 1m and 3m 8/21 clouds (side + minutes on that side)
      if (sym === "$SPX" && done.length > 60) {
        const sideRun = (bars) => { const cl = bars.map((c) => c.close), a = ema(cl, 8), b = ema(cl, 21), n = cl.length - 1, up = a[n] > b[n];
          let run = 0; for (let j = n; j >= 0 && (a[j] > b[j]) === up; j--) run++; return { up, run }; };
        st.tf1 = { ...(st.tf1 || {}), [sym]: sideRun(done) };
        const g3s = aggregate(done, 3).filter((b) => b.datetime + 180000 <= now);
        if (g3s.length > 25) st.tf3 = { ...(st.tf3 || {}), [sym]: sideRun(g3s) };
      }
      const intra = intradayLevels(done, t.date, null);
      const L = { pdh: D.pdh, pdl: D.pdl, pdc: D.pdc, atr: D.atr, atrLevels: lv, ...intra };
      const c0 = rth.length ? rth[rth.length - 1].close : price;
      const c3 = rth.length ? rth[Math.max(0, rth.length - 4)].close : price;
      if (!dry) {
        // option side of the scorecard: the signal's contract at the ask when it triggers, at the bid when it's scored
        const res = resolveTracks(st, sym, rth, now, t);
        const needEntry = (st.track || []).filter((x) => x.sym === sym && x.contract && x.enteredAt && x.optEntry == null);
        const needExit = res.filter((x) => x.contract && x.R != null);
        const osyms = [...new Set([...needEntry, ...needExit].map((x) => x.contract.symbol))];
        if (osyms.length) {
          const oq = await schwab(token, "/marketdata/v1/quotes?fields=quote&symbols=" + osyms.map(encodeURIComponent).join(",")).catch(() => ({}));
          const Qo = (s) => oq[s] && oq[s].quote;
          for (const x of needEntry) { const o = Qo(x.contract.symbol); if (o && o.askPrice > 0) x.optEntry = o.askPrice; }
          for (const x of needExit) { const o = Qo(x.contract.symbol); if (o && o.bidPrice != null) x.optExit = o.bidPrice; }
        }
        resolved.push(...res);
        if (sym === "$SPX") mgmtMsgs.push(...manageTrades(st, sym, rth, now, t, (() => { const b = aggregate(done, 3).filter((x) => x.datetime + 180000 <= now); return b.length > 30 ? ema(b.map((x) => x.close), 21).at(-1) : null; })()));
      }

      // ---- large moves ----
      for (const [k, name] of [["+1", "+1 ATR"], ["-1", "−1 ATR"], ["+2", "+2 ATR"], ["-2", "−2 ATR"]]) {
        if (k[0] === "+" ? price >= lv[k] : price <= lv[k]) found.push({
          kind: "big", sym, key: `big:${sym}:${k}`, once: true, color: COLORS.big,
          title: `📈 LARGE MOVE ${show(sym)} hit ${name}`,
          text: `${show(sym)} ${r2(price)} reached ${name} (${lv[k]}) from yesterday's close ${D.pdc}. Daily ATR $${D.atr}.`,
        });
      }
      if (rth.length > 15) {
        const a = rth[rth.length - 16].close;
        if (Math.abs(c0 - a) >= D.atr * 0.5) found.push({
          kind: "big", sym, key: `fast:${sym}`, cooldown: 30, color: COLORS.big,
          title: `📈 FAST MOVE ${show(sym)} ${c0 > a ? "up" : "down"} ${r2(Math.abs(c0 - a))} in 15 min`,
          text: `${show(sym)} ${r2(a)} → ${r2(c0)}: ${Math.round((Math.abs(c0 - a) / D.atr) * 100)}% of the daily ATR in 15 minutes.`,
        });
      }

      // ---- shared context: Saty cloud (8/13/21/200) on 3m (scalp, ETH) and 10m (day, ETH), Phase Oscillator, VWAP, volume ----
      const side = (r) => (r && r.state === "bullish" ? "bull" : r && r.state === "bearish" ? "bear" : null);
      // 3m bars (SPX: the last few days too, so the 3m EMAs are settled at the open)
      const b3 = aggregate(done, 3).filter((b) => b.datetime + 180000 <= now);
      const rib3 = b3.length >= 21 ? ribbon(b3) : null;
      // ---- RIBBON FLIP WITH CONVICTION on 1m / 3m (user 11/17): 13/48 conviction cross + the 8/21 fast cloud the same way ----
      // Test (scripts/conviction-test.mjs, 33 days): 1m REVERSAL (phase was stretched the other way) 38 trades +0.17R at 2R, 68% +5 before -5,
      // +0.50R before 11:30; 1m EARLY (cross before the phase turns) 25 trades +0.68R; MOMENTUM chase (phase already rising) -0.17R; 3m weak.
      // Watch-only: the data collector trades every one so the learning confirms it live.
      if (sym === "$SPX" && t.min >= OPEN + 5 && t.min < CLOSE - 15) {
        // regular-hours bars, like your Scalp 1m / 3m charts (the white conviction arrows there)
        const d1r = done.filter((b) => { const mm = et(b.datetime).min; return mm >= OPEN && mm < CLOSE; });
        for (const [N, bars] of [[1, d1r], [3, aggregate(d1r, 3).filter((b) => b.datetime + 180000 <= now)]]) {
          if (!bars || bars.length < 70) continue;
          const cl = bars.map((b) => b.close), E = { 8: ema(cl, 8), 13: ema(cl, 13), 21: ema(cl, 21), 48: ema(cl, 48) }, i = bars.length - 1;
          const up = E[13][i] >= E[48][i];
          // the 13/48 cross happened on this bar or up to 3 bars ago (still on that side), and the 8/21 cloud agrees now
          let k = -1;
          for (let q = 0; q <= 3; q++) { const a = E[13][i - q] >= E[48][i - q], b = E[13][i - q - 1] >= E[48][i - q - 1]; if (a !== up) break; if (a !== b) { k = q; break; } }
          if (k < 0 || (E[8][i] >= E[21][i]) !== up) continue;
          const crossAt = bars[i - k].datetime;
          const trs = bars.map((b, j) => (j ? Math.max(b.high, bars[j - 1].close) - Math.min(b.low, bars[j - 1].close) : b.high - b.low));
          let av = trs.slice(0, 14).reduce((x, y) => x + y, 0) / 14; const atr = trs.map((x, j) => (j < 14 ? null : (av = (av * 13 + x) / 14)));
          const osc = ema(cl.map((x, j) => (atr[j] ? ((x - E[21][j]) / (3 * atr[j])) * 100 : 0)), 3);
          const ext = osc.slice(i - 20, i), rev = up ? Math.min(...ext) <= -61.8 : Math.max(...ext) >= 61.8;
          const mom = up ? osc[i] > 0 && osc[i] > osc[i - 1] : osc[i] < 0 && osc[i] < osc[i - 1];
          const type = rev ? "REVERSAL" : mom ? "MOMENTUM" : "EARLY";
          const lo = Math.min(...bars.slice(i - 9).map((b) => b.low)), hi = Math.max(...bars.slice(i - 9).map((b) => b.high)), minS = N === 1 ? 2 : 3;
          const cap = N === 1 ? 10 : 15;   // a big impulse flip is not skipped (11/17 12:06): the stop is capped instead
          const stop = up ? Math.max(Math.min(lo, c0 - minS), c0 - cap) : Math.min(Math.max(hi, c0 + minS), c0 + cap), risk = Math.abs(c0 - stop);
          const tgt = up ? c0 + 2 * risk : c0 - 2 * risk, stat = N === 3 ? "3m version was weak in the test (watch it build a record)"
            : type === "REVERSAL" ? "test: 68% reached +5 before -5, +0.17R at 2R (+0.50R before 11:30)" : type === "EARLY" ? "test: 56% win, +0.68R at 2R" : "test: chasing after momentum is already running lost (-0.17R); better on a pullback";
          found.push({
            kind: "setup", sym, key: `conv${N}m:${up ? "bull" : "bear"}:${t.date}:${crossAt}`, once: true, color: up ? COLORS.bull : COLORS.bear,
            track: { dir: up ? "bull" : "bear", entry: r2(c0), stop: r2(stop), target: r2(tgt), needTrigger: false },
            // the 3m version is on the winners list (11/30 review of the bot's own records), so it trades when listed
            noTradeWhy: keepList(env).includes(`conv${N}m`) ? undefined : "ribbon flip with conviction: watch only while it builds a live record (the data collector trades it)",
            title: `🎯 SPX ${N}m RIBBON FLIP + CONVICTION · ${type} ${up ? "CALLS ▲" : "PUTS ▼"} ${r2(c0)}${keepList(env).includes(`conv${N}m`) ? "" : " (watch)"}`,
            text: `${N}m 13 EMA crossed ${up ? "above" : "below"} the 48 (conviction arrow) with the 8/21 fast cloud ${up ? "up" : "down"}`
              + ` · phase ${r2(osc[i])}${rev ? ` (was ${up ? "oversold" : "overbought"} in the last 20 bars: reversal)` : mom ? " (already running: momentum)" : " (turning early)"}.`
              + `
**Entry:** ~${r2(c0)} · **Stop:** ${r2(stop)} (${r2(risk)} pts, the last 10 bars' ${up ? "low" : "high"}) · **Target:** 2R ${r2(tgt)}, or ride until the ${N}m 8/21 cloud flips back`
              + `
${stat}`,
          });
        }
      }
      // ---- C / P REVERSAL BUBBLES on 1m / 3m (user 11/30: "trade only the signals from the 1 and 3mins chart. puts when puts
      // bubble comes on and calls when call signal comes on"). Same logic as the thinkorswim study and the journal chart, with the
      // 10m + 1h trend. Bought the moment the bubble first shows (it can still repaint); out past the turn or on the opposite bubble.
      // Live-style test (scripts/bubble-live-test.mjs, 41 days, SPX points): 3m +0.47R (104 trades), 1m 0.00R (258).
      if (keepList(env).some((f) => f.startsWith("bub")) && sym === "$SPX" && t.min >= OPEN + 6 && t.min < 940) {
        const day1 = done.filter((b) => { const mm = et(b.datetime).min; return mm >= OPEN && mm < CLOSE; });
        const h10 = (await history(token, { symbol: sym, frequencyType: "minute", frequency: "10", startDate: String(now - 30 * 864e5), endDate: String(now), needExtendedHoursData: "false" }))
          .filter((b) => { const mm = et(b.datetime).min; return mm >= OPEN && mm < CLOSE; });
        const h60 = [];   // hourly candles on the 9:30 grid, like thinkorswim
        for (const b of h10) {
          const start = b.datetime - ((et(b.datetime).min - OPEN) % 60) * 60000, x = h60[h60.length - 1];
          if (x && x.datetime === start) x.close = b.close; else h60.push({ datetime: start, close: b.close });
        }
        for (const [N, bars, atrRev] of [[1, day1, 3], [3, aggregate(day1, 3).filter((b) => b.datetime + 180000 <= now), 2]]) {
          const win = bars.slice(-400), x = reversalBubbles(win, atrRev).at(-1);
          if (!x || x.i < win.length - 2) continue;   // only a bubble that has just appeared
          const up = x.call, dir = up ? "bull" : "bear";
          if (bubbleTrend(h10, h60, win[x.i].datetime) !== (up ? 1 : -1)) continue;
          // confluence (user 12/3: "i just don't want signals i want good confluence"): needs 3 of 5 on 1m, 2 of 5 on 3m;
          // the higher the score the better both halves of the SPX test did (scripts/bubble-filter-test.mjs)
          const sc = bubbleScore(win, x.i, up, D), need = Number(env.BUBBLE_MIN_SCORE_OVERRIDE) || (N === 1 ? 3 : 2);
          if (sc.score < need) continue;
          const turn = win[x.pivot][up ? "low" : "high"], stop = r2(up ? turn - 0.5 : turn + 0.5);
          if ((up ? c0 - stop : stop - c0) < 1) continue;
          found.push({
            kind: "setup", sym, key: `bub${N}m:${dir}:${win[x.pivot].datetime}`, once: true, why: true, color: up ? COLORS.bull : COLORS.bear,
            track: { dir, entry: r2(c0), stop, target: null, needTrigger: false },
            title: `🔵 SPX ${N}m ${up ? "C" : "P"} BUBBLE · ${up ? "CALLS ▲" : "PUTS ▼"} ${r2(c0)}`,
            text: `${N}m ${up ? "C (call)" : "P (put)"} reversal bubble at ${r2(x.price)}, with the 10m and 1h trend ${up ? "up" : "down"}. Confluence ${sc.score}/5${sc.score > need ? " (strong)" : ""}.`
              + `\n**Entry:** ~${r2(c0)} · **Stop:** ${stop} (past the turn) · **Also out:** on the opposite bubble`
              + `\n**Why:** a new ${N}m ${up ? "C" : "P"} bubble in the trend's direction. Bubbles repaint: this one can still move.`,
          });
        }
      }
      // ---- 3m 21 EMA crossing the 200 EMA (user 11/16: "3mins 21 crossing 200 ... plays that work for scalps too") ----
      // Test (scripts/ema21x200-test.mjs): alone ~breakeven on 3m (26 crosses / 33 days), +0.19R at 2R on 5m since March (93),
      // "pullback to the 21 then ride it" +0.69R on 5m. Watch-only: the data collector trades every cross with its full context
      // (GEX regime, your lines, phase, ribbon) so the learning finds WHEN it works.
      if (sym === "$SPX" && rib3 && b3.length >= 260 && t.min >= OPEN + 10 && t.min < CLOSE - 15) {
        const prev3 = ribbon(b3.slice(0, -1));
        if (prev3 && prev3.longTerm !== rib3.longTerm) {
          const up = rib3.longTerm === "bullish", e200 = rib3.ema[200], e21x = rib3.ema[21];
          const stop = up ? Math.min(c0 - 3, e200 - 0.5) : Math.max(c0 + 3, e200 + 0.5), risk = Math.abs(c0 - stop), tgt = up ? c0 + 2 * risk : c0 - 2 * risk;
          found.push({
            kind: "setup", sym, key: `x21:${up ? "bull" : "bear"}:${t.date}:${rib3.barTime}`, once: true, color: up ? COLORS.bull : COLORS.bear,
            track: { dir: up ? "bull" : "bear", entry: r2(c0), stop: r2(stop), target: r2(tgt), needTrigger: false },
            noTradeWhy: "3m 21/200 cross: watch only until it proves itself live (the data collector trades it)",
            title: `🔀 SPX 3m 21 EMA CROSSED ${up ? "ABOVE" : "BELOW"} THE 200 · ${up ? "CALLS ▲" : "PUTS ▼"} ${r2(c0)} (watch)`,
            text: `3m 21 EMA ${r2(e21x)} just crossed ${up ? "above" : "below"} the 200 EMA ${r2(e200)}: the 3m trend turned ${up ? "up" : "down"}.`
              + `
**Entry:** ~${r2(c0)}, or better the first pullback to the 3m 21 EMA · **Stop:** ${r2(stop)} (other side of the 200) · **Target:** 2R ${r2(tgt)}`
              + `
Backtest: alone about a coin flip on 3m; best as the pullback-to-the-21 entry in the direction of GEX / your levels. Watch only while it builds a live record.`,
          });
        }
      }
      // SPY 3m volume for the quiet-pullback read on SPX (SPX has no volume)
      if (sym === "SPY") st.spyVol3 = b3.slice(-12).map((b) => b.volume);
      const osc3 = phaseOsc(b3);
      const box3 = osc3 ? compressionBox(b3, osc3._track) : null;
      // 10m: from 5-minute bars over 5 days, refreshed every 10 minutes
      st.tf10 = st.tf10 || {};
      if (!st.tf10[sym] || t.min % 10 < 2 || force) {
        // 5-minute bars back to the anchored-VWAP date (at least 5 days): 10m cloud/oscillator/box, AVWAP, hourly 20/21
        const [ad, atm] = String(env.AVWAP_ANCHOR || "").split(" ");
        const anchor = ad ? etToMs(ad, atm || "09:30") : null;
        const m5 = await history(token, { symbol: sym, frequencyType: "minute", frequency: "5", startDate: String(Math.min(anchor || now, now - 5 * 864e5)), endDate: String(now) });
        const b10 = aggregate(m5, 10).filter((b) => b.datetime + 600000 <= now);
        const o10 = phaseOsc(b10);
        st.tf10[sym] = {
          rib: ribbon(b10), osc: o10 && { ...o10, _track: undefined, _osc: undefined }, box: o10 ? compressionBox(b10, o10._track) : null,
          // 10m Vomy / iVomy (kept until a newer one; the 3m 13-retest entry must come within 40 minutes)
          vomy10: (() => { const v = vomy(b10); return v ? { dir: v.dir, at: now, bar: v.bar.datetime, ema48: v.ema48 } : (st.tf10[sym] && st.tf10[sym].vomy10) || null; })(),
          lastClose: b10.length ? b10[b10.length - 1].close : null, prevClose: b10.length > 1 ? b10[b10.length - 2].close : null,
          avwap: anchor ? avwap(m5, anchor) : null,
          cloudH: cloud2021(aggregate(m5, 60).filter((b) => b.datetime + 3600000 <= now)),
          ema21h: (() => { const r = ribbon(aggregate(m5, 60).filter((b) => b.datetime + 3600000 <= now)); return r ? r.ema[21] : null; })(),
          chop: chop(b10),
          // PDF 2 10m checklist entry (SPX): regular-hours 10m bars, as backtested
          ckl: sym === "$SPX" ? (() => {
            const r = b10.filter((b) => { const mm = et(b.datetime).min; return mm >= 570 && mm < 960; });
            const start = r.findIndex((b) => et(b.datetime).date === t.date);
            const out = {};
            for (const dirC of ["bull", "bear"]) {
              const c = checklist10(r, start, (b) => et(b.datetime).min, D.atrLevels, D.atr, dirC);
              if (c) out[dirC] = { ...c, barAt: c.bar.datetime, at: now };
            }
            return out;
          })() : null,
        };
      }
      const T10 = st.tf10[sym];
      const rib10 = T10.rib, osc10 = T10.osc, AV = T10.avwap, SW = D.swing;
      // ---- YOUR LINES as training: touch -> held / broke / chop, judged on the timeframe you drew each line on ----
      if (sym === "$SPX" && myLevels.length && done.length && t.min >= OPEN && t.min < CLOSE) {
        const lastBar = done[done.length - 1];
        const gx = gexReg(c0), lctx = { gex: gx === "+" ? "positive" : gx === "-" ? "negative" : null, r3: rib3 ? rib3.state : null, r10: rib10 ? rib10.state : null, min: t.min };
        const { started, outcomes } = trackLines({ items: myLevels, st, bar: lastBar, now, t, ctx: lctx });
        if (outcomes.length && !dry) { const lg = (await readJSON(env, "lines:log")) || { items: [] }; lg.items = [...lg.items, ...outcomes].slice(-3000); await writeJSON(env, "lines:log", lg); linesLog = lg.items; }
        for (const s0 of started) {
          const x = s0.item, bull = s0.acting === "support", lab = x.label || (x.type === "trend" ? "trendline" : "level");
          const S1 = lineStats(linesLog, { tf: x.tf, acting: s0.acting }), S2 = lineStats(linesLog, { tf: x.tf, acting: s0.acting, gex: lctx.gex });
          const rate = (r) => (r.n ? `held ${r.held} / broke ${r.broke} / chop ${r.chop} of ${r.n}` : "no record yet");
          const stop = bull ? s0.lo - s0.R * 0.6 : s0.hi + s0.R * 0.6, tgt = bull ? c0 + s0.R * 1.5 : c0 - s0.R * 1.5, zone = x.type === "box" ? `${r2(s0.lo)}–${r2(s0.hi)}` : r2(s0.v);
          found.push({
            kind: "setup", sym, key: `myline:${x.at}:${t.date}:${t.min}`, once: true, color: bull ? COLORS.bull : COLORS.bear,
            track: { dir: bull ? "bull" : "bear", entry: r2(c0), stop: r2(stop), target: r2(tgt), needTrigger: false },
            noTradeWhy: "your line: watch only, the data collector trades the bounce so the bot learns how your lines behave",
            title: `📍 SPX AT YOUR ${s0.acting.toUpperCase()}${x.type === "box" ? " ZONE" : ""} · ${lab} ${zone} (drawn on ${x.tf || "?"}) · bounce or break?`,
            text: `SPX ${r2(c0)} touched your ${x.type === "trend" ? "trendline" : x.type === "box" ? "zone" : "line"} **${lab}** ${zone} from ${bull ? "above (acting as support)" : "below (acting as resistance)"}${x.role && x.role !== "auto" && x.role !== s0.acting ? ` · you marked it ${x.role}` : ""}.`
              + `
**Your ${tfGroup(x.tf)} ${s0.acting} lines:** ${rate(S1)}${lctx.gex ? ` · in ${lctx.gex} GEX: ${rate(S2)}` : ""}`
              + `
GEX ${lctx.gex || "?"} · 3m ${lctx.r3 || "?"} · 10m ${lctx.r10 || "?"} · judged on ${x.tf || "3m"}: held = ${s0.R} pts back ${bull ? "up" : "down"}, broke = ${s0.R} pts through`
              + `
**Bounce play:** ${bull ? "calls" : "puts"} ~${r2(c0)}, stop ${r2(stop)} (through the line) · target ${r2(tgt)}. **Break play:** wait for a 3m close through ${bull ? r2(s0.lo) : r2(s0.hi)} and go the other way.`,
          });
        }
      }
      const dtr = dtrPct(intra.hod, intra.lod, D.atr, D.pdc);

      // ---- choppy-day guard: Choppiness Index > 61.8 on 10m AND (cloud flipping or 4+ VWAP crosses in the last hour) ----
      const crosses = rth.length > 20 ? vwapCrosses(rth, 60) : 0;
      const choppy = T10.chop != null && T10.chop > 61.8 && ((rib10 && rib10.flips >= 2) || crosses >= 4);
      const was = st.chop[sym];
      if (rth.length > 30 && choppy !== !!(was && was.on) && !(was && now - was.at < 30 * 60000)) {
        st.chop[sym] = { on: choppy, at: now };
        found.push({
          kind: "chop", sym, key: `chop:${sym}:${choppy}:${Math.floor(now / 1800000)}`, once: true, color: choppy ? COLORS.big : COLORS.bull,
          title: choppy ? `⚠️ CHOP ${show(sym)}: choppy conditions` : `✅ ${show(sym)}: trend back (chop cleared)`,
          text: choppy
            ? `Choppiness ${T10.chop} (10m), 10m cloud flips ${rib10 ? rib10.flips : "—"} in 6 bars, ${crosses} VWAP crosses in the last hour. Only A+ setups until it clears; no momentum alerts.`
            : `Choppiness ${T10.chop}, ${crosses} VWAP crosses in the last hour. Normal alerts resume.`,
        });
      }
      let scalpDir = side(rib3), vwap = intra.vwap, surge = null;
      if (rth.length >= 10) {
        const last5 = rth.slice(-5).reduce((s, c) => s + c.volume, 0);
        const before = rth.slice(0, -5);
        const avg5 = before.length ? (before.reduce((s, c) => s + c.volume, 0) / before.length) * 5 : 0;
        surge = sym === "$SPX" || !avg5 ? null : last5 / avg5;
      }
      const keyLevels = [
        ["ORB high", intra.orbh], ["ORB low", intra.orbl], ["yesterday's high", D.pdh], ["yesterday's low", D.pdl], ["PDC", D.pdc],
        ["premarket high", intra.pmh], ["premarket low", intra.pml], ["VWAP", vwap],
        ...Object.entries(lv).filter(([k]) => Math.abs(+k) <= 2).map(([k, v]) => [LEVEL_NAMES[k] || `ATR ${k[0] === "+" ? "+" : "−"}${(+k.slice(1) * 100).toFixed(1)}%`, v]),
        ...(AV ? [["anchored VWAP", AV.vwap], ["AVWAP +1σ", AV.up1], ["AVWAP −1σ", AV.dn1], ["AVWAP +2σ", AV.up2], ["AVWAP −2σ", AV.dn2]] : []),
        ...(SW ? [["Swing call trigger", SW.atrLevels["+0.236"]], ["Swing put trigger", SW.atrLevels["-0.236"]]] : []),
        // 21 EMAs on the scalp (3m), day (10m), multiday (1h) and daily charts: pullback zones
        ["3m EMA 21", rib3 && rib3.ema[21]], ["10m EMA 21", T10.rib && T10.rib.ema[21]], ["1h EMA 21", T10.ema21h], ["daily EMA 21", D.ema21d],
        ["daily EMA 200", D.ema200d], ["weekly EMA 21", D.ema21w],
        ...(D.position ? [["Quarterly pivot", D.position.prevClose], ["Quarterly call trigger", D.position.atrLevels["+0.236"]], ["Quarterly put trigger", D.position.atrLevels["-0.236"]],
          ["Quarterly Golden Gate up", D.position.atrLevels["+0.382"]], ["Quarterly Golden Gate down", D.position.atrLevels["-0.382"]],
          ["Quarterly midrange up", D.position.atrLevels["+0.618"]], ["Quarterly midrange down", D.position.atrLevels["-0.618"]]] : []),
        // Multiday (weekly ATR levels) and Long-term (yearly ATR levels), from your Saty setups
        ...(D.multiday ? [["Weekly pivot", D.multiday.prevClose], ["Weekly call trigger", D.multiday.atrLevels["+0.236"]], ["Weekly put trigger", D.multiday.atrLevels["-0.236"]],
          ["Weekly Golden Gate up", D.multiday.atrLevels["+0.382"]], ["Weekly Golden Gate down", D.multiday.atrLevels["-0.382"]],
          ["Weekly midrange up", D.multiday.atrLevels["+0.618"]], ["Weekly midrange down", D.multiday.atrLevels["-0.618"]]] : []),
        ...(D.longterm ? [["Yearly pivot", D.longterm.prevClose], ["Yearly call trigger", D.longterm.atrLevels["+0.236"]], ["Yearly put trigger", D.longterm.atrLevels["-0.236"]],
          ["Yearly Golden Gate up", D.longterm.atrLevels["+0.382"]], ["Yearly Golden Gate down", D.longterm.atrLevels["-0.382"]]] : []),
        // your posted weekly thesis levels (#spx-training bigger-picture post), SPX only
        ...(sym === "$SPX" ? myLevels.filter((x) => x.type !== "trend" && isFinite(x.price)).map((x) => ["your drawn " + (x.label || "level"), +x.price, x.tf ? tfTol(x.tf)[0] * 2 : USER_ZONE]) : []),
        // your trendlines: their value right now (the line extended to the current time)
        ...(sym === "$SPX" ? ((plans.SPY || plans.SPX || {}).plan || {}).levels || [] : []).filter((x) => x.spx).map((x) => ["your plan " + x.type + " (idea)", x.spx, USER_ZONE]),
        ...(sym === "$SPX" ? myLevels.filter((x) => x.type === "box" && now / 1000 >= Math.min(x.t1, x.t2)).map((x) => ["your zone " + (x.label || ""), r2((+x.p1 + +x.p2) / 2), Math.abs(x.p1 - x.p2) / 2 + (x.tf ? tfTol(x.tf)[0] : USER_ZONE)]) : []),
        ...(sym === "$SPX" ? myLevels.filter((x) => x.type === "trend" && x.t2 !== x.t1).map((x) => ["your trendline " + (x.label || ""), r2(x.p1 + ((x.p2 - x.p1) * (now / 1000 - x.t1)) / (x.t2 - x.t1)), USER_ZONE]) : []),
        ...(sym === "$SPX" && thesis && thesis.levels ? thesis.levels.map((x) => ["your " + x.name, x.price, x.zone ?? thesis.zone ?? USER_ZONE]) : []),
      ];
      // SPX gamma levels (call wall, put wall, flip, Eye of Sauron, biggest nodes); SPY gets them divided by the SPX/SPY ratio
      const gconv = sym === "$SPX" ? 1 : sym === "SPY" && ratio ? 1 / ratio : null;
      if (GX && gconv) {
        const add = (name, v) => v != null && keyLevels.push([name, r2(v * gconv)]);
        add("GEX call wall " + GX.callWall, GX.callWall); add("GEX put wall " + GX.putWall, GX.putWall); add("gamma flip", GX.flip);
        if (GX.eye) add("Eye of Sauron " + GX.eye.strike, GX.eye.strike);
        [...GX.strikes].sort((a, b) => Math.abs(b.gex) - Math.abs(a.gex)).slice(0, 3).forEach((r) => add(`GEX node ${r.strike}`, r.strike));
      }
      // ---- Saty SCALP ATR levels (your 1m chart): refreshed when the 4h period changes (9:30 / 13:00) ----
      let SC = null;
      if (sym === "$SPX") {
        const k4now = t.date + "#" + (t.min >= 780 ? 1 : 0);
        if ((!st.scalp || st.scalp.k !== k4now) && (!st.scalpTry || now - st.scalpTry > 5 * 60000 || (st.scalp && st.scalp.k !== k4now && t.min >= 781))) {
          st.scalpTry = now;
          try {
            const m1x = await history(token, { symbol: sym, frequencyType: "minute", frequency: "1", startDate: String(now - 15 * 864e5), endDate: String(now), needExtendedHoursData: "false" });
            const s = scalpLevels(m1x, D.dcl || {}, now); if (s && s.k === k4now) st.scalp = s;
          } catch (e) {}
        }
        SC = st.scalp && st.scalp.k === k4now ? st.scalp : null;
        // they act as support / resistance on the 1m (user 11/17): key levels for exits and confluence
        if (SC) for (const [n, v] of Object.entries(SC.atrLevels)) if (Math.abs(v - price) <= 60 && Math.abs(+n) <= 1.236) keyLevels.push(["Scalp ATR " + (n === "+1" || n === "-1" ? n + " ATR" : (+n > 0 ? "+" : "−") + (Math.abs(+n) * 100).toFixed(1) + "%"), v]);
        if (SC) keyLevels.push(["Scalp prev close", SC.pc]);
      }
      // ---- SCALP ATR RETEST (user 11/17, the 12:05 / 12:13 calls): a strong 1m impulse breaks a Scalp ATR level, price comes back,
      //      tests it and holds (closes back away from it) -> ride to the next Scalp level. Test (10 days): 27 setups, ~breakeven
      //      alone (better midday and for puts) -> the paper account takes it at 1 contract until it proves itself live.
      if (sym === "$SPX" && SC && t.min >= OPEN + 15 && t.min < CLOSE - 15 && !(t.min >= 780 && t.min < 792)) {
        const td = done.filter((c) => et(c.datetime).date === t.date && et(c.datetime).min >= OPEN);
        const FS = [-1.236, -1, -0.786, -0.618, -0.5, -0.382, -0.236, 0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.236];
        const lvS = FS.map((f) => r2(SC.pc + SC.atr * f)), nameS = (f) => (f === 0 ? "prev close" : (f > 0 ? "+" : "−") + (Math.abs(f) === 1 ? "1 ATR" : (Math.abs(f) * 100).toFixed(1) + "%"));
        const i = td.length - 1;
        if (i >= 15) {
          const b = td[i], pb = td[i - 1];
          let hit = null;
          for (const dir of [1, -1]) for (let j = 0; j < lvS.length && !hit; j++) {
            const nj = j + dir; if (nj < 0 || nj >= lvS.length) continue;
            const v = lvS[j], nx = lvS[nj], gap = Math.abs(nx - v), tol = Math.max(1, 0.08 * gap);
            const prior = td.slice(i - 15, i - 1).some((x) => (dir > 0 ? x.close >= v + 0.15 * gap : x.close <= v - 0.15 * gap));
            const imp = td.slice(i - 12, i - 1).some((x) => (dir > 0 ? x.close - x.open >= 0.4 * gap && x.close >= v + 0.3 * gap && x.open <= v + 0.1 * gap : x.open - x.close >= 0.4 * gap && x.close <= v - 0.3 * gap && x.open >= v - 0.1 * gap));
            const ext = dir > 0 ? Math.min(b.low, pb.low) : Math.max(b.high, pb.high);
            const touch = dir > 0 ? ext <= v + tol && ext >= v - 0.25 * gap : ext >= v - tol && ext <= v + 0.25 * gap;
            const rej = dir > 0 ? b.close >= v + tol * 0.5 && b.close > b.open && b.close > pb.close : b.close <= v - tol * 0.5 && b.close < b.open && b.close < pb.close;
            const r10 = rib10 && rib10.state, against10 = r10 === (dir > 0 ? "bearish" : "bullish");
            if (prior && touch && rej && !against10) hit = { dir, j, v, nx, gap, imp, r10 };
          }
          if (hit) {
            const up = hit.dir > 0, c0 = b.close, stop = r2(hit.v - hit.dir * 0.3 * hit.gap), risk = Math.abs(c0 - stop);
            found.push({
              kind: "setup", sym, key: `atrhold:${up ? "bull" : "bear"}:${t.date}:${FS[hit.j]}:${SC.k}`, once: true, color: up ? COLORS.bull : COLORS.bear,
              track: { dir: up ? "bull" : "bear", entry: r2(c0), stop, target: hit.nx, needTrigger: false },
              title: `🎚️ SPX SCALP ATR RETEST ${up ? "CALLS ▲" : "PUTS ▼"} · held ${nameS(FS[hit.j])} ${hit.v} → next ${hit.nx}`,
              text: `Price ${hit.imp ? "broke the Scalp ATR " + nameS(FS[hit.j]) + " level " + hit.v + " with a strong 1m impulse" : "got " + (up ? "above" : "below") + " the Scalp ATR " + nameS(FS[hit.j]) + " level " + hit.v}, came back, tested it and held (closed ${up ? "back above" : "back below"} it). 10m ribbon: ${hit.r10 || "?"}.`
                + `\n**Entry:** ~${r2(c0)} · **Stop:** ${stop} (${r2(risk)} pts, ${up ? "below" : "above"} the level) · **Target:** next Scalp level ${hit.nx} (${nameS(FS[hit.j + hit.dir])})`
                + `\nTests: 1m (24 days) +0.18R with the 10m ribbon, +0.34R mixed, −0.05R against (skipped); best 11:30-2:00. 5m since March: negative overall, so 1 contract while it builds a live record.`,
            });
          }
        }
      }
      // key levels for the paper trader's "rejected at a level" exit
      if (big(sym)) (st.kl = st.kl || {})[sym] = keyLevels.filter(([, v]) => v != null && isFinite(v)).map(([n, v]) => [n, r2(v)]);

      // ---- SPX: trend day, Golden Gate, 21 EMA pullbacks, Vomy, opening read (Saty training notes) ----
      if (sym === "$SPX" && rth.length >= 3) {
        const vs = vixState();
        const b3rth = aggregate(rth, 3).filter((b) => b.datetime + 180000 <= now);
        const TS = trendScore({ closes3: b3rth.map((b) => b.close), orbh: intra.orbh, orbl: intra.orbl, lv, rib3, rib10, cloudH: T10.cloudH, vix: vs, choppy, dtr });
        st.trendDay = st.trendDay || {};
        const td = st.trendDay[sym];
        st.trendNow = TS && { dir: TS.dir, score: TS.score, max: TS.max, bits: TS.bits, trend: TS.trend, at: now };
        if (td && td.active && TS && TS.trend && td.dir === TS.dir) td.lastOk = now;
        if (TS && TS.trend && t.min >= 585 && (!td || !td.active || td.dir !== TS.dir)) {
          st.trendDay[sym] = { active: true, dir: TS.dir, since: hhmm(t.min), at: now, lastOk: now };
          const up = TS.dir === "bull";
          found.push({
            kind: "trend", sym, key: `trend:${t.date}:${TS.dir}:${Math.floor(now / 1800000)}`, once: true, color: up ? COLORS.bull : COLORS.bear,
            title: `${up ? "📈" : "📉"} TREND MODE ${up ? "UP" : "DOWN"} · SPX ${r2(c0)} (${TS.score}/${TS.max})`,
            text: TS.bits.map((b) => "✓ " + b).join("\n")
              + `\nIn the replay this read was right 72-79% of the time over the next 30-60 minutes (it is not a call on the whole day).`
              + `\n**How to trade it:** ${up ? "calls" : "puts"} only, don't chase. Buy pullbacks to the 3m 21 EMA / 8-13 (the bot posts 🎯 21 EMA PULLBACK when one holds).`
              + `\nTargets: Golden Fib ${up ? "+" : "−"}61.8% ${r2(lv[up ? "+0.618" : "-0.618"])}, then ${up ? "+1" : "−1"} ATR ${r2(lv[up ? "+1" : "-1"])}. Don't fade it while the 10m ribbon stays ${up ? "green" : "red"}.`,
          });
        } else if (td && td.active && TS && (TS.score <= 3 || now - (td.lastOk || td.at) > 60 * 60000 || (rib10 && rib10.state === (td.dir === "bull" ? "bearish" : "bullish")))) {
          td.active = false; td.ended = hhmm(t.min);
          found.push({
            kind: "trend", sym, key: `trendend:${t.date}:${td.dir}:${Math.floor(now / 1800000)}`, once: true, color: COLORS.big,
            title: `⚠️ Trend mode ${td.dir === "bull" ? "up" : "down"} ended · SPX ${r2(c0)}`,
            text: `10m ribbon ${rib10 ? rib10.state : "—"}, trend score ${TS.score}/${TS.max}. Stop adding ${td.dir === "bull" ? "calls" : "puts"}; protect runners.`,
          });
        }
        // Golden Gate: crossing ±38.2% → ~60% odds of reaching ±61.8% (Golden Fib)
        for (const [k, fib, up] of [["+0.382", "+0.618", true], ["-0.382", "-0.618", false]]) {
          const g = lv[k];
          if (g == null || !(up ? c3 < g && c0 >= g : c3 > g && c0 <= g)) continue;
          // PDF 14 (Tezak) check on our data, SPY 5m Apr-Nov 2026: gate → Golden Fib same day 76% if opened before 10:00,
          // ~67% 10:00-12:00, only 20-25% after 12:00. Golden Fib → full ATR only ~33%, so the Golden Fib is the main target.
          const late = t.min >= 720, odds = t.min < 600 ? "~75%" : t.min < 720 ? "~65%" : "only ~20-25%";
          const dirG = up ? "bull" : "bear";
          // arm the Golden Gate pullback for the rest of the day (PDF 7)
          st.ggArm = st.ggArm && st.ggArm.date === t.date ? st.ggArm : { date: t.date };
          if (!st.ggArm[dirG]) st.ggArm[dirG] = { at: hhmm(t.min), n: 0 };
          // PDF 7 backtest: buying the cross itself before noon WITH the 3m ribbon stacked: SPY 5m 62 trades ~81% wins +0.29R,
          // SPX 3m 16 trades +0.20R; after noon it lost (−0.13R). Stop past the 3m 48 EMA, target the Golden Fib.
          const A3 = barAtr(b3);
          if (!late && side(rib3) === dirG && A3 && rib3.ema[48] != null && (up ? lv[fib] - c0 > A3 : c0 - lv[fib] > A3)) {
            const stop = up ? rib3.ema[48] - A3 * 0.5 : rib3.ema[48] + A3 * 0.5;
            found.push({
              kind: "setup", sym, key: `ggo:${t.date}:${k}`, once: true, color: up ? COLORS.bull : COLORS.bear,
              track: { dir: dirG, entry: r2(c0), stop: r2(stop), target: lv[fib], needTrigger: false },
              title: `🌉 GOLDEN GATE GO ${up ? "CALLS ▲" : "PUTS ▼"} · SPX ${r2(c0)} crossed ${up ? "+" : "−"}38.2% at ${hhmm(t.min)}`,
              text: `**Entry:** now ~${r2(c0)} · **Stop:** ${r2(stop)} (past the 3m 48 EMA) · **Target:** Golden Fib **${r2(lv[fib])}**`
                + `\nCrossed the Golden Gate ${r2(g)} before noon with the 3m ribbon stacked ${up ? "up" : "down"}: it reaches the Golden Fib the same day ${odds} of the time. Take most profit there (full ATR only ~1 in 3).`
                + `\nMissed it? The bot also posts the pullback to the 3m ribbon after the gate.`,
            });
            continue;
          }
          found.push({
            kind: "gg", sym, key: `gg:${t.date}:${k}`, once: true, color: late ? COLORS.big : COLORS.star,
            title: `🌉 GOLDEN GATE ${up ? "+" : "−"}38.2% crossed${late ? " (late, low odds)" : ""} · SPX ${r2(c0)}`,
            text: `SPX crossed ${r2(g)} at ${hhmm(t.min)}. Opened at this time of day, it reaches the Golden Fib ${up ? "+" : "−"}61.8% **${r2(lv[fib])}** the same day ${odds} of the time.`
              + (late ? `\n**Late gate:** after noon it usually stalls. Don't buy the cross. A pullback to the 3m ribbon can still work (the bot posts it).`
                : `\n**How to trade it:** the 3m ribbon isn't stacked ${up ? "up" : "down"} yet (3m ${rib3 ? rib3.state : "—"}), so don't chase the cross: wait for the pullback to the 3m ribbon (the bot posts it), target ${r2(lv[fib])}.`),
          });
        }
        // Golden Gate pullback (PDF 7): after the gate is crossed, a 3m pullback to the 13 EMA holding the 48, target the Golden Fib.
        // Backtest: SPY 5m 91 trades +0.17R, SPX 3m 28 trades +0.17R, works morning and afternoon. Max 2 per side per day.
        if (st.ggArm && st.ggArm.date === t.date) {
          for (const dirG of ["bull", "bear"]) {
            const arm = st.ggArm[dirG];
            if (!arm || arm.n >= 2) continue;
            const up = dirG === "bull", fib = lv[up ? "+0.618" : "-0.618"];
            if (fib == null || (up ? intra.hod >= fib : intra.lod <= fib)) continue;   // Golden Fib already reached: done for the day
            const gp = ggPullback(b3, dirG, fib);
            if (!gp) continue;
            const key = `ggpb:${gp.bar.datetime}:${dirG}`;
            if (st.fired && st.fired[key]) continue;
            arm.n++;
            found.push({
              kind: "setup", sym, key, once: true, color: up ? COLORS.bull : COLORS.bear,
              track: { dir: dirG, entry: r2(gp.entry), stop: r2(gp.stop), target: fib, needTrigger: false },
              title: `🌉 GOLDEN GATE PULLBACK ${up ? "CALLS ▲" : "PUTS ▼"} · SPX ${r2(gp.entry)}`,
              text: `**Entry:** now ~${r2(gp.entry)} · **Stop:** ${r2(gp.stop)} (past the 3m 48 EMA ${gp.ema48}) · **Target:** Golden Fib **${r2(fib)}**`
                + `\nThe gate was crossed at ${arm.at}; the 3m pulled back to the 13 EMA ${gp.ema13}, held the 48 and closed back ${up ? "up" : "down"}. Saty's "buy the pullback to a trending ribbon".`,
            });
          }
        }
        // 21 EMA pullback (scalp entry) in the trend-day direction, or wherever the 10m and 3m ribbons agree
        const tdNow = st.trendDay[sym] && st.trendDay[sym].active ? st.trendDay[sym].dir : null;
        const pbDir = tdNow || (!choppy && side(rib10) && side(rib10) === side(rib3) ? side(rib10) : null);
        let pb = pbDir ? pullback21(b3, pbDir) : null;
        // regime filter (replay: +0.05R with the 1h cloud agreeing, −0.08R against): the 1h 20/21 cloud must agree
        if (pb && T10.cloudH !== (pb.dir === "bull" ? "up" : "down")) pb = null;
        if (pb) {
          const up = pb.dir === "bull";
          const ggCrossed = rth.some((c) => (up ? c.high >= lv["+0.382"] : c.low <= lv["-0.382"]));
          const fib = lv[up ? "+0.618" : "-0.618"], fibHit = up ? intra.hod >= fib : intra.lod <= fib;
          const next = Object.values(lv).filter((v) => (up ? v > pb.entry : v < pb.entry)).sort((x, y) => (up ? x - y : y - x))[0];
          const target = ggCrossed && !fibHit ? fib : next;
          const stack = [["10m", T10.rib && T10.rib.ema[21]], ["1h", T10.ema21h], ["daily", D.ema21d]]
            .filter(([, v]) => v != null && Math.abs(v - pb.ema21) <= D.atr * 0.08).map(([n, v]) => `${n} 21 EMA ${r2(v)}`);
          const cf = pbConfluence({ dir: pb.dir, trendOn: tdNow === pb.dir, stack, spyVol3: st.spyVol3, ggCrossed, cloudH: T10.cloudH, vix: vs });
          found.push({
            kind: "setup", sym, key: `pb21:${pb.bar.datetime}:${pb.dir}`, once: true, color: up ? COLORS.bull : COLORS.bear,
            track: { dir: pb.dir, entry: pb.entry, stop: pb.stop, target: target ?? null, needTrigger: true },
            title: `🎯 SPX 21 EMA PULLBACK ${up ? "CALLS ▲" : "PUTS ▼"}${tdNow ? " · trend mode" : ""}${stack.length ? " · stacked 21s" : ""}`,
            text: `**Entry:** 1m close ${up ? "above" : "below"} **${r2(pb.entry)}** · **Stop:** ${r2(pb.stop)} · **Target:** ${target != null ? r2(target) : "—"}${ggCrossed && !fibHit ? " (Golden Fib)" : ""} · expires in 9 min`
              + `\n3m bar pulled into the 21 EMA ${pb.ema21} (8 ${pb.ema8} / 13 ${pb.ema13}) and closed back ${up ? "above" : "below"} the 13`
              + `\nConfluence ${cf.score}/6: ${cf.bits.join(" · ")}`,
          });
        }
        // Trendline break (Saty: pullback to the ribbon, trendline over the pullback, enter on the break). Same trend + 1h cloud filters as pb21.
        {
          const tb0 = pbDir ? trendBreak(b3, pbDir) : null;
          const tb = tb0 && T10.cloudH === (tb0.dir === "bull" ? "up" : "down") ? tb0 : null;
          if (tb) {
            const up = tb.dir === "bull";
            const next = Object.values(lv).filter((v) => (up ? v > tb.entry : v < tb.entry)).sort((x, y) => (up ? x - y : y - x))[0];
            const sp = D && D.atr && D.pdc ? stepProb((tb.entry - D.pdc) / D.atr) : null;
            found.push({
              kind: "setup", sym, key: `tlbrk:${tb.bar.datetime}:${tb.dir}`, once: true, color: up ? COLORS.bull : COLORS.bear,
              track: { dir: tb.dir, entry: r2(tb.entry), stop: r2(tb.stop), target: next != null ? r2(next) : null, needTrigger: false },
              title: `📐 SPX TRENDLINE BREAK ${up ? "CALLS ▲" : "PUTS ▼"}`,
              text: `**Entry:** now ~${r2(tb.entry)} · **Stop:** ${r2(tb.stop)} (past the pullback and the 21 EMA ${tb.ema21}) · **Target:** next level ${next != null ? r2(next) : "—"}`
                + (sp ? `
Odds (Tezak study): from ${(sp.from * 100).toFixed(1)}% ATR the next level is reached ${Math.round(sp.p * 100)}% of the time.` : "")
                + `
3m closed ${up ? "above" : "below"} the pullback trendline (${tb.line}) in a ${up ? "rising" : "falling"} ribbon after dipping to the 21 EMA: Saty's break-of-the-pullback entry.`,
            });
          }
        }
        // PDF 2 10m checklist: trigger + 34/50 trend + <70% ATR used, then the 10m pullback to the 8/21 EMA (SPY 10m 106 trades +0.29R)
        for (const dirC of ["bull", "bear"]) {
          const ck = T10.ckl && T10.ckl[dirC];
          if (!ck || now - ck.at > 12 * 60000 || t.min >= 930) continue;
          const up = dirC === "bull";
          found.push({
            kind: "setup", sym, key: `ckl10:${ck.barAt}:${dirC}`, once: true, color: up ? COLORS.bull : COLORS.bear,
            track: { dir: dirC, entry: r2(ck.entry), stop: r2(ck.stop), target: r2(ck.target), needTrigger: false },
            title: `✅ SPX 10m CHECKLIST ${up ? "CALLS ▲" : "PUTS ▼"} · pullback to the ${ck.pulled}`,
            text: `**Entry:** now ~${r2(ck.entry)} · **Stop:** ${r2(ck.stop)} (past the 10m 34/50 cloud) · **Target:** midrange **${r2(ck.target)}**, runners to ${r2(ck.full)}`
              + `\nSaty's day-trade checklist: 10m close ${up ? "above the call" : "below the put"} trigger, ${up ? "above" : "below"} the 34/50 cloud, under 70% of the ATR used, then the pullback to the ${ck.pulled} held.`,
          });
        }
        // ±1 ATR snap-back (PDF 1 mean reversion): first 3m close back inside after touching ±1 ATR, target the midrange.
        // SPX replay 9 results +0.56R (fading +1 ATR with puts +0.79R; bouncing off −1 ATR with calls weak everywhere → calls watch-only).
        for (const dirS of t.min < 930 ? ["bull", "bear"] : []) {
          const sn = atrSnap(b3rth, lv, D.atr, dirS);
          if (!sn) continue;
          const up = dirS === "bull";
          found.push({
            kind: "setup", sym, key: `atr1:${t.date}:${dirS}`, once: true, color: up ? COLORS.bull : COLORS.bear,
            track: { dir: dirS, entry: r2(sn.entry), stop: r2(sn.stop), target: r2(sn.target), needTrigger: false },
            ...(up ? { noTradeWhy: "calls side of the snap-back is watch-only (weak in every test)" } : {}),
            title: `🪃 SPX ±1 ATR SNAP-BACK ${up ? "CALLS ▲ (watch only)" : "PUTS ▼"} · ${r2(sn.entry)}`,
            text: `**Entry:** now ~${r2(sn.entry)} · **Stop:** ${r2(sn.stop)} (past today's extreme) · **Target:** midrange **${r2(sn.target)}**`
              + `\nSPX stretched to the ${up ? "−" : "+"}1 ATR ${sn.full} (a full day's range) and the 3m just closed back inside: the move is exhausted, fade it back toward the midrange.`,
          });
        }
        // 1m breakout scalp (your 1m scalping test): 9:35-12:00 only, watch-only until the scorecard confirms it on new days
        if (t.min >= 575 && t.min < 720 && !(st.bo1mUntil > now)) {
          const all1 = done.map((c) => ({ ...c, t: et(c.datetime) })).filter((c) => c.t.min >= OPEN && c.t.min < CLOSE);
          const bo = breakout1m(all1);
          const risk = bo ? Math.abs(c0 - bo.stop) : 0;
          if (bo && risk >= 1.5 && risk <= 15) {
            const up = bo.dir === "bull", tgt = up ? c0 + 2 * risk : c0 - 2 * risk;
            st.bo1mUntil = now + 10 * 60000;
            found.push({
              kind: "setup", sym, key: `bo1m:${t.date}:${t.min}`, once: true, color: up ? COLORS.bull : COLORS.bear,
              track: { dir: bo.dir, entry: r2(c0), stop: r2(bo.stop), target: r2(tgt), needTrigger: false },
              noTradeWhy: "new 1m scalp: watch only until it proves itself on new days (test: +0.24R before noon)",
              title: `⚡ SPX 1m BREAKOUT SCALP ${up ? "CALLS ▲" : "PUTS ▼"} · ${r2(c0)} (watch only)`,
              text: `**Entry:** now ~${r2(c0)} · **Stop:** ${r2(bo.stop)} (past the 1m 21 EMA, ${r2(risk)} pts) · **Target:** 2R **${r2(tgt)}** · out within 30 min`
                + `\n1m close ${up ? "above the last 20 candles' high" : "below the last 20 candles' low"} with the 1m 8/21/48 EMAs stacked ${up ? "up" : "down"}. Quick scalp: entries and exits on the 1m chart.`,
            });
          }
        }
        // 8 EMA ride (PDF 5): in trend mode, a 3m test of the top of the ribbon that holds (replay: 212 trades, +0.51R; +0.10R without the 3 best days)
        const p8 = tdNow ? pullback8(b3, tdNow) : null;
        if (p8) {
          const up = p8.dir === "bull";
          const tgt = [lv["+0.236"], lv["+0.382"], lv["+0.618"], lv["+1"], lv["-0.236"], lv["-0.382"], lv["-0.618"], lv["-1"], D.pdc]
            .filter((v) => v != null && (up ? v > p8.entry + D.atr * 0.05 : v < p8.entry - D.atr * 0.05)).sort((x, y) => (up ? x - y : y - x))[0];
          found.push({
            kind: "setup", sym, key: `pb8:${p8.bar.datetime}:${p8.dir}`, once: true, color: up ? COLORS.bull : COLORS.bear,
            track: { dir: p8.dir, entry: p8.entry, stop: p8.stop, target: tgt ?? null, needTrigger: true },
            title: `🏄 SPX 8 EMA RIDE ${up ? "CALLS ▲" : "PUTS ▼"} · trend mode`,
            text: `**Entry:** 1m close ${up ? "above" : "below"} **${r2(p8.entry)}** · **Stop:** ${r2(p8.stop)} · **Target:** ${tgt != null ? r2(tgt) : "—"} · expires in 9 min`
              + `\nStrong trend: the 3m tested the 8 EMA ${p8.ema8} (top of the ribbon) without reaching the 21 and held. Like Saty's chart that rode the 8 EMA to full range.`,
          });
        }
        // ORB break-and-hold (allowed in the opening window): 2 closes beyond the 9:30-9:33 range with the 10m ribbon agreeing
        const ob = t.min < 630 ? orbBreak(b3rth, intra.orbh, intra.orbl, rib10) : null;
        if (ob) {
          const up = ob.dir === "bull";
          const next = Object.values(lv).filter((v) => (up ? v > ob.entry : v < ob.entry)).sort((x, y) => (up ? x - y : y - x))[0];
          found.push({
            kind: "setup", sym, key: `orb:${t.date}:${ob.dir}`, once: true, color: up ? COLORS.bull : COLORS.bear,
            track: { dir: ob.dir, entry: ob.entry, stop: ob.stop, target: next ?? null, needTrigger: true },
            title: `🚪 SPX OPENING RANGE BREAK ${up ? "CALLS ▲" : "PUTS ▼"} (holding)`,
            text: `**Entry:** 1m close ${up ? "above" : "below"} **${r2(ob.entry)}** · **Stop:** ${r2(ob.stop)} · **Target:** ${next != null ? r2(next) : "—"} · expires in 9 min`
              + `\nTwo 3m closes ${up ? "above" : "below"} the opening range ${ob.orbl}–${ob.orbh} with the 10m ribbon ${rib10 ? rib10.state : "—"}.`,
          });
        }
        // 1-MINUTE ORB (open, traded): 9:30-9:35 range, two 1m closes beyond it, on the same side of yesterday's close.
        // Stop = middle of the range, target 2R, entries 9:37-10:30, once per side per day.
        // Test (scripts/orb-test.mjs): 1m Oct-Nov 25 trades 60% win +0.48R; 5m version over 8 months 163 trades +0.11R.
        if (sym === "$SPX" && t.min >= 577 && t.min < 630 && D.pdc != null) {
          const or5 = rth.filter((c) => c.t.min < OPEN + 5);
          const aft = rth.filter((c) => c.t.min >= OPEN + 5);
          if (or5.length >= 4 && aft.length >= 2) {
            const oh = Math.max(...or5.map((c) => c.high)), ol = Math.min(...or5.map((c) => c.low)), mid = (oh + ol) / 2;
            const a = aft.at(-1), p = aft.at(-2), pp = aft.at(-3);
            for (const [dir, beyond] of [["bull", (c) => c.close > oh], ["bear", (c) => c.close < ol]]) {
              const up = dir === "bull";
              if (!(beyond(a) && beyond(p) && !(pp && beyond(pp)))) continue;          // exactly the 2nd close beyond
              if (up ? a.close <= D.pdc : a.close >= D.pdc) continue;                   // with yesterday's close
              const risk = Math.abs(a.close - mid);
              if (risk < 0.5 || risk > 30) continue;
              const tgt = up ? a.close + 2 * risk : a.close - 2 * risk;
              found.push({
                kind: "setup", sym, key: `orb1m:${t.date}:${dir}`, once: true, color: up ? COLORS.bull : COLORS.bear,
                track: { dir, entry: r2(a.close), stop: r2(mid), target: r2(tgt), needTrigger: false },
                title: `🚪 SPX 1m ORB BREAK ${up ? "CALLS ▲" : "PUTS ▼"} · open`,
                text: `**Entry:** now ~${r2(a.close)} · **Stop:** ${r2(mid)} (middle of the opening range) · **Target:** ${r2(tgt)} (2R)`
                  + `\nTwo 1m closes ${up ? "above" : "below"} the 9:30-9:35 range ${r2(ol)}–${r2(oh)}, ${up ? "above" : "below"} yesterday's close ${D.pdc}.`,
              });
            }
          }
        }
        // 1-MINUTE CLOUD FLIP SCALP (traded): the 1m 8/21 cloud flips after 5+ minutes the other way (downtrend -> uptrend
        // for calls, the mirror for puts) and the 3m 8/21 cloud agrees within 9 minutes. 9:45-2:00, stop past the 5-bar
        // low/high, target 2R. Test (scripts/flip1m-test.mjs CONFIRM=1, 32 days): 134 trades, 53% win, +0.42R; without 3m +0.09R.
        if (sym === "$SPX" && t.min >= 586 && t.min <= 841) {
          const d1 = done.filter((c) => { const m = et(c.datetime).min; return m >= OPEN && m < CLOSE; });
          if (d1.length > 60) {
            const cl = d1.map((c) => c.close), f8 = ema(cl, 8), f21 = ema(cl, 21), n = d1.length - 1;
            const g3 = aggregate(d1, 3).filter((b) => b.datetime + 180000 <= now), c3 = g3.map((b) => b.close);
            const up3 = g3.length > 25 ? ema(c3, 8).at(-1) > ema(c3, 21).at(-1) : null;
            const nowUp = f8[n] > f21[n];
            // the 1m flip ARMS the trade; the entry comes once the 3m cloud agrees, within 9 minutes of the flip
            // (test: 134 trades 53% +0.42R vs 66 trades +0.49R when both had to flip on the same minute; catches reversals)
            let f = n; while (f > 0 && (f8[f - 1] > f21[f - 1]) === nowUp) f--;
            let run = 0; for (let j = f - 1; j >= 0 && (f8[j] > f21[j]) !== nowUp; j--) run++;
            if (n - f <= 9 && run >= 5 && up3 === nowUp) {
              const dir = nowUp ? "bull" : "bear", up = nowUp, last5 = d1.slice(-5), a = d1[n];
              const stop = up ? Math.min(...last5.map((c) => c.low)) - 0.25 : Math.max(...last5.map((c) => c.high)) + 0.25;
              const risk = Math.abs(a.close - stop);
              if (risk >= 0.75 && risk <= 12) {
                const tgt = up ? a.close + 2 * risk : a.close - 2 * risk;
                found.push({
                  kind: "setup", sym, key: `flip1m:${d1[f].datetime}:${dir}`, once: true, color: up ? COLORS.bull : COLORS.bear,
                  track: { dir, entry: r2(a.close), stop: r2(stop), target: r2(tgt), needTrigger: false },
                  title: `⚡ SPX 1m CLOUD FLIP ${up ? "CALLS ▲" : "PUTS ▼"} · scalp`,
                  text: `**Entry:** now ~${r2(a.close)} · **Stop:** ${r2(stop)} · **Target:** ${r2(tgt)} (2R) · scalp, out within ~30 min`
                    + `\n1m 8/21 cloud flipped ${up ? "UP after " + run + " min of downtrend" : "DOWN after " + run + " min of uptrend"}${n - f ? ` (${n - f} min ago)` : ""}, 3m cloud ${n - f ? "now confirms" : "already"} ${up ? "up" : "down"}.`,
                });
              }
            }
          }
        }
        // 15-MINUTE OPENING RANGE (9:30-9:45) on 3m bars (user's chart, scripts/or-setups-test.mjs):
        //  BREAK-AND-RETEST (traded): an earlier 3m close beyond the OR edge, now a 3m bar tags the edge (within 1.5 pts) and
        //   closes back outside with a body in the break direction. Stop 1.5 pts inside the edge, target = measured move
        //   (the OR height again from the entry). Test: 3m 30 trades 27% win +0.99R; 5m 152 trades 28% win +0.21R.
        //  SWEEP + ENGULFING (watch only): a 3m bar takes out the OR low/high, then an engulfing 3m bar closes back inside;
        //   stop 2 pts past the sweep, target 2R. Test: 3m 12 trades +0.20R, 5m 68 trades +0.09R: small edge, measured first.
        if (sym === "$SPX" && t.min >= 588 && t.min <= 721) {
          const r1 = done.filter((c) => { const x = et(c.datetime); return x.date === t.date && x.min >= OPEN && x.min < CLOSE; });
          const or15 = r1.filter((c) => et(c.datetime).min < OPEN + 15);
          const g3o = aggregate(r1, 3).filter((b) => b.datetime + 180000 <= now && et(b.datetime).min >= OPEN + 15);
          if (or15.length >= 14 && g3o.length >= 2) {
            const H = Math.max(...or15.map((c) => c.high)), L = Math.min(...or15.map((c) => c.low)), b = g3o.at(-1), p = g3o.at(-2);
            const earlier = g3o.slice(0, -1);
            const bo = { bull: earlier.some((x) => x.close > H), bear: earlier.some((x) => x.close < L) };
            const sig = (setup, dir, stop, target, title, why, watch) => {
              const up = dir === "bull", risk = (b.close - stop) * (up ? 1 : -1);
              if (risk <= 0.5 || risk > 25 || (target - b.close) * (up ? 1 : -1) <= 0) return;
              found.push({
                kind: "setup", sym, key: `${setup}:${t.date}:${dir}`, once: true, color: up ? COLORS.bull : COLORS.bear,
                track: { dir, entry: r2(b.close), stop: r2(stop), target: r2(target), needTrigger: false },
                ...(watch ? { noTradeWhy: watch } : {}),
                title, text: `**Entry:** ~${r2(b.close)} · **Stop:** ${r2(stop)} · **Target:** ${r2(target)}\n${why} Opening range (9:30-9:45) ${r2(L)}–${r2(H)}.`,
              });
            };
            if (bo.bull && b.low <= H + 1.5 && b.close > H && b.close > b.open)
              sig("orrt", "bull", H - 1.5, b.close + (H - L), `🔁 SPX OR BREAK & RETEST CALLS ▲ · 15-min range`, `Broke above the OR high ${r2(H)}, came back to test it and held. Target = the range height again (measured move): wins ~1 in 4 but the winners are big.`);
            if (bo.bear && b.high >= L - 1.5 && b.close < L && b.close < b.open)
              sig("orrt", "bear", L + 1.5, b.close - (H - L), `🔁 SPX OR BREAK & RETEST PUTS ▼ · 15-min range`, `Broke below the OR low ${r2(L)}, came back to test it and held. Target = the range height again (measured move): wins ~1 in 4 but the winners are big.`);
            const engUp = b.close > b.open && b.close >= Math.max(p.open, p.close) && b.open <= Math.min(p.open, p.close);
            const engDn = b.close < b.open && b.close <= Math.min(p.open, p.close) && b.open >= Math.max(p.open, p.close);
            if (Math.min(p.low, b.low) < L && b.close > L && engUp) {
              const st = Math.min(p.low, b.low) - 2;
              sig("orsw", "bull", st, b.close + 2 * (b.close - st), `🧹 SPX OR SWEEP + ENGULFING CALLS ▲ (watch only)`, `Swept the OR low ${r2(L)} (to ${r2(Math.min(p.low, b.low))}) and a bullish engulfing 3m bar closed back inside.`, "OR sweep + engulfing: small edge in the test, the data collector measures it");
            }
            if (Math.max(p.high, b.high) > H && b.close < H && engDn) {
              const st = Math.max(p.high, b.high) + 2;
              sig("orsw", "bear", st, b.close - 2 * (st - b.close), `🧹 SPX OR SWEEP + ENGULFING PUTS ▼ (watch only)`, `Swept the OR high ${r2(H)} (to ${r2(Math.max(p.high, b.high))}) and a bearish engulfing 3m bar closed back inside.`, "OR sweep + engulfing: small edge in the test, the data collector measures it");
            }
          }
        }
        // EARLY REVERSAL (watch-only, data collector trades it): the 1m 8/21 flips after 10+ minutes the other way, within 10
        // minutes price reclaims the session VWAP (typical-price mean) and the 1m Phase Oscillator had been at an extreme
        // (<= -61.8 before a call flip, >= +61.8 before a put flip). No 3m wait, so it catches V-reversals early.
        // Test (scripts/reversal-test.mjs, 32 days): 74 trades, 45% win, +0.13R (the 3m-confirmed flip: +0.42R).
        if (sym === "$SPX" && t.min >= 586 && t.min <= 955) {
          const d1 = done.filter((c) => { const m = et(c.datetime).min; return m >= OPEN && m < CLOSE; });
          const today1 = d1.filter((c) => et(c.datetime).date === t.date);
          if (d1.length > 80 && today1.length > 15) {
            const cl = d1.map((c) => c.close), f8 = ema(cl, 8), f21 = ema(cl, 21), n = d1.length - 1, po1 = phaseOsc(d1.slice(-400));
            const oscArr = po1 ? po1._osc : null, off = d1.length - Math.min(400, d1.length);
            const nowUp = f8[n] > f21[n];
            let f = n; while (f > 0 && (f8[f - 1] > f21[f - 1]) === nowUp) f--;
            let run = 0; for (let j = f - 1; j >= 0 && (f8[j] > f21[j]) !== nowUp; j--) run++;
            const vwapT = today1.reduce((s, c) => s + (c.high + c.low + c.close) / 3, 0) / today1.length, a = d1[n];
            const before = d1.slice(Math.max(0, f - 10), f);
            const prevOsc = oscArr ? oscArr.slice(Math.max(0, f - run - off), Math.max(0, f - off)) : [];
            const extreme = prevOsc.length && (nowUp ? Math.min(...prevOsc) <= -61.8 : Math.max(...prevOsc) >= 61.8);
            const reclaim = nowUp ? a.close > vwapT && before.some((c) => c.close < vwapT) : a.close < vwapT && before.some((c) => c.close > vwapT);
            if (n - f <= 10 && run >= 10 && extreme && reclaim) {
              const up = nowUp, dir = up ? "bull" : "bear", last5 = d1.slice(-5);
              const stop = up ? Math.min(...last5.map((c) => c.low)) - 0.25 : Math.max(...last5.map((c) => c.high)) + 0.25, risk = Math.abs(a.close - stop);
              if (risk >= 0.75 && risk <= 15) {
                const tgt = up ? a.close + 2 * risk : a.close - 2 * risk;
                found.push({
                  kind: "setup", sym, key: `rev1m:${d1[f].datetime}:${dir}`, once: true, color: up ? COLORS.bull : COLORS.bear,
                  track: { dir, entry: r2(a.close), stop: r2(stop), target: r2(tgt), needTrigger: false },
                  noTradeWhy: "early reversal (no 3m confirmation): watch only, the data collector measures it (test +0.13R)",
                  title: `↩️ SPX EARLY REVERSAL ${up ? "CALLS ▲" : "PUTS ▼"} · 1m (watch only)`,
                  text: `**Entry:** ~${r2(a.close)} · **Stop:** ${r2(stop)} · **Target:** ${r2(tgt)} (2R)`
                    + `\n1m cloud flipped ${up ? "UP" : "DOWN"} after ${run} min, price ${up ? "reclaimed" : "lost"} VWAP ${r2(vwapT)}, Phase Oscillator was ${up ? "oversold" : "overbought"}. The 3m cloud hasn't confirmed yet: early and riskier.`,
                });
              }
            }
          }
        }
        // Vomy / iVomy (3m): stacked ribbon breaks and holds the 48 EMA
        // Vomy, Saty's way (replay: 20 trades, 75% wins, +0.72R; 3m-only version −0.08R):
        // 1) the 10m chart confirms a Vomy / iVomy (stacked ribbon, 2 closes through the 48) → heads-up
        // 2) within 40 minutes, a 3m bar retests the 13 EMA and is rejected in that direction → the trade
        const V10 = T10.vomy10;
        if (V10 && now - V10.at <= 12 * 60000 && !st.fired[`vomy10:${V10.bar}`]) {
          const up = V10.dir === "bull";
          found.push({
            kind: "setup", sym, key: `vomy10:${V10.bar}`, once: true, color: COLORS.big,
            title: `${up ? "🐬 iVOMY" : "🤮 VOMY"} confirmed on the SPX 10m: watch for the 3m 13 EMA retest`,
            text: `The 10m ribbon was stacked ${up ? "down" : "up"} and SPX broke and held ${up ? "above" : "below"} the 10m 48 EMA ${V10.ema48}. `
              + `Next 40 minutes: a 3m pullback to the 13 EMA that gets rejected is the entry (the bot posts it). Not a trade by itself.`,
          });
        }
        st.vomy10 = V10 && now - V10.at <= 40 * 60000 ? V10 : st.vomy10 && now - st.vomy10.at <= 40 * 60000 ? st.vomy10 : null;
        const rt = st.vomy10 ? vomyRetest13(b3) : null;
        // PDF 6 confluence: momentum must turn with the trade (3m Phase Oscillator); a recent squeeze is shown as a plus
        const vMom = rt && osc3 && (rt.dir === "bear" ? osc3.value < osc3.prev : osc3.value > osc3.prev);
        const vSqz = osc3 && osc3._track && osc3._track.slice(-15).includes(1);
        if (rt && rt.dir === st.vomy10.dir && vMom) {
          const up = rt.dir === "bull";
          const next = Object.values(lv).filter((v) => (up ? v > rt.entry : v < rt.entry)).sort((x, y) => (up ? x - y : y - x))[0];
          found.push({
            kind: "setup", sym, key: `vomy:${rt.bar.datetime}:${rt.dir}`, once: true, color: up ? COLORS.bull : COLORS.bear,
            track: { dir: rt.dir, entry: rt.entry, stop: rt.stop, target: next ?? null, needTrigger: true },
            title: `${up ? "🐬 iVOMY" : "🤮 VOMY"} SPX ${up ? "CALLS ▲" : "PUTS ▼"} · 10m confirmed, 3m 13 retest`,
            text: `**Entry:** 1m close ${up ? "above" : "below"} **${r2(rt.entry)}** · **Stop:** ${r2(rt.stop)} (a close back through the 13) · **Target:** ${next != null ? r2(next) : "—"} · expires in 9 min`
              + `\n10m ${up ? "inverse Vomy" : "Vomy"} confirmed, then the 3m retested its 13 EMA ${rt.ema13} and was rejected.`
              + `\n✓ Phase Oscillator turning ${up ? "up" : "down"} (${osc3.prev} → ${osc3.value})${vSqz ? " · ✓ coming out of a squeeze" : ""}`,
          });
        }
        // opening read at 9:40: where SPX opened vs the trigger box, the VIX pivot, the trend-day check
        if (t.min >= 580 && t.min <= 592 && !st.openRead) {
          st.openRead = t.date;
          let vp = null;
          try {
            const vd = await history(token, { symbol: "$VIX", periodType: "year", period: "1", frequencyType: "daily", frequency: "1", needExtendedHoursData: "false" });
            const vl = dayLevels(vd, t.date);
            vp = vl && st.vix10 ? marketPivot(st.vix10.last, vl.atrLevels, 0.5) : null;
          } catch (e) {}
          st.vixPivot = vp;
          const op = intra.open, near = (v) => op != null && v != null && Math.abs(op - v) <= D.atr * 0.06;
          const ct = r2(lv["+0.236"]), pt = r2(lv["-0.236"]);
          // PDF 11 says a trigger open usually returns to the previous close. Our data (SPY 5m Apr-Nov 2026) says the opposite came first:
          // the Golden Gate was hit before the previous close on 31 of 44 trigger opens (~70%); both get hit on ~70% of such days (10 yrs daily).
          const read = near(lv["+0.236"]) ? `Opened at the **call trigger** ${ct}. In our data it reached the call Golden Gate ${r2(lv["+0.382"])} first ~70% of the time (continuation), before any trip back to the previous close ${D.pdc}. Favor calls while it holds the trigger; lose it and the previous close is the magnet.`
            : near(lv["-0.236"]) ? `Opened at the **put trigger** ${pt}. In our data it reached the put Golden Gate ${r2(lv["-0.382"])} first ~70% of the time (continuation), before any trip back to the previous close ${D.pdc}. Favor puts while it holds below; reclaim the trigger and the previous close is the magnet.`
            : op > lv["-0.236"] && op < lv["+0.236"] ? `Opened inside the trigger box (${pt}–${ct}): expect chop until a trigger breaks; a clean break often runs to the Golden Gate.`
            : op > lv["+0.236"] ? `Opened above the call trigger ${ct}: bullish while it holds; pullbacks to the trigger or the 3m 21 EMA are the entries.`
            : `Opened below the put trigger ${pt}: bearish while it holds; pullbacks to the trigger or the 3m 21 EMA are the entries.`;
          found.push({
            kind: "open", sym, key: `open:${t.date}`, once: true, color: COLORS.plan,
            title: `🌅 SPX opening read · ${r2(op)} (previous close ${D.pdc})`,
            text: read
              + `\nVIX ${st.vix10 ? st.vix10.last : "—"}${vp ? ` · Saty pivot ${vp} (above = bearish SPX, below = bullish; no edge in our test yet, info only)` : ""}`
              + (thesis && thesis.scenarios ? `\n**Your weekly thesis (${thesis.date}):** ${thesis.scenarios.join(" · ")}` : "")
              + `\nTrend-day check: ${TS ? `${TS.score}/${TS.max} ${TS.dir === "bull" ? "up" : "down"}${TS.bits.length ? " (" + TS.bits.join(", ") + ")" : ""}` : "—"}`,
          });
        }
        // ---- Kill the Leaderboard (your EOD framework + Saty's EOD cards): plan at 3:30, fakeout fade 3:30-3:45, real shake at 3:40 ----
        const LB = GX && GX.lb;
        if (LB && LB.top && t.min >= 930 && t.min < 959) {
          const tax = LB.tax || [], G0 = LB.gamma0 || {};
          // the kill: shake the biggest tax-list name (calls in profit → push down, puts in profit → push up); empty board → pin on the growing node
          const victim = tax[0] || null;
          const pin = G0.growing ?? LB.maxPain ?? G0.maxStrike ?? null;
          const killDir = victim ? (victim.type === "C" ? "bear" : "bull") : pin != null ? (pin > c0 ? "bull" : "bear") : null;
          const walls = [GX.putWall, GX.callWall];
          // GEX REGIME (dealer gamma): above the flip dealers are long gamma and DAMPEN moves (pins hold, fades work);
          // below it they are short gamma and AMPLIFY moves (pins break, the day's move runs toward the wall).
          // Last half hour rule (Baltussen et al.; GEX-scalping-tradingbot): -GEX follow the move since the open, +GEX fade it.
          const regime = gexReg(c0);
          const nearFlip = GX.flip != null && Math.abs(c0 - GX.flip) <= D.atr * 0.05;
          const open0 = rth[0] && rth[0].open, dayMv = open0 ? c0 - open0 : 0;
          const flatDay = !open0 || Math.abs(dayMv) < c0 * 0.001;
          const gexDir = regime && !flatDay && !nearFlip ? (regime === "-" ? (dayMv > 0 ? "bull" : "bear") : (dayMv > 0 ? "bear" : "bull")) : null;
          const gexAgree = gexDir && killDir ? gexDir === killDir : null;
          const wallTo = (d) => (d === "bull" ? GX.callWall : GX.putWall);
          const gexTxt = regime == null ? "**GEX regime:** —"
            : `**GEX regime: ${regime === "+" ? "POSITIVE" : "NEGATIVE"}** (SPX ${r2(c0)} ${regime === "+" ? "above" : "below"} the flip ${GX.flip ?? "—"}): dealers ${regime === "+" ? "dampen moves → pins hold, fade the day" : "amplify moves → pins break, follow the day toward the wall"}.`
              + (nearFlip ? " ⚠ Right at the flip: regime unclear, small size." : flatDay ? " Flat day: no follow/fade call." : `
Day ${dayMv > 0 ? "+" : ""}${r2(dayMv)} pts since the open → GEX says **${gexDir === "bull" ? "CALLS" : "PUTS"}**${gexAgree === true ? " ✅ agrees with the kill" : gexAgree === false ? " ⚠ disagrees with the kill: smaller size or skip" : ""}.`);
          const rangeTxt = walls[0] && walls[1] ? `${walls[0]}–${walls[1]} (${Math.round(walls[1] - walls[0])} pts)` : "—";
          const riskTxt = "**Risk:** profits only (skip EOD if the day is red) · size for zero (premium = max loss, no stop) · limit orders only · targets set in advance: ½ off at +100% (or ⅔ at +50%), ¼ at +200%, runner for the cash-settle.";
          if (t.min < 937) found.push({
            kind: "setup", sym, key: `eodplan:${t.date}`, once: true, color: COLORS.star,
            // scored (not paper traded): the GEX follow/fade call from 3:30 to the close
            ...(gexDir ? { track: { dir: gexDir, entry: r2(c0), stop: r2(gexDir === "bull" ? c0 - D.atr * 0.1 : c0 + D.atr * 0.1), target: wallTo(gexDir) ?? null, needTrigger: false },
              noTradeWhy: "EOD GEX regime call: measured before the paper account trades it" } : {}),
            title: `🎯 EOD PLAN · Kill the Leaderboard · SPX ${r2(c0)}`,
            text: (tax.length ? `**Board populated** (100k+ volume, last well above its VWAP): ${tax.slice(0, 3).map((c) => `${c.label} ${Math.round(c.vol / 1000)}k, +${c.pnlPct}% vs VWAP`).join(" · ")}.
The kill: shake ${victim.label} holders → favor SPX ${killDir === "bear" ? "down" : "up"}.`
                : `**Board empty** (no 100k+ winners above VWAP): no shake to plan. Expect a pin on the gamma node that is growing${pin != null ? `: **${pin}**` : ""}.`)
              + `
${gexTxt}
**Walls / range:** ${rangeTxt}. ${regime === "-" ? "Short gamma: a break toward a wall can run to it." : "Don't plan beyond the walls."}`
              + `
**Likely pin:** ${pin ?? "—"}${G0.growing != null ? ` (gaining gamma over the last ${G0.window} min)` : ""} · max pain ${LB.maxPain ?? "—"} · max-gamma strike ${G0.maxStrike ?? "—"}${GX.eye ? ` · Eye of Sauron ${GX.eye.strike} (magnet, then violent repel)` : ""}`
              + `
**Fakeout watch (~3:30-3:45):** a run ${killDir === "bear" ? "UP" : "DOWN"} into a positive-gamma node (${(G0.posNodes || []).slice(0, 3).join(", ") || "—"}) or key level is likely the fakeout: fade it. A push through a negative node (${(G0.negNodes || []).join(", ") || "—"}) that gets reclaimed is the fakeout too.`
              + `
${riskTxt}`,
          });
          // fakeout fade: price ran AGAINST the kill into a positive-gamma node / key level and the 1m candle is rejecting it
          if (killDir && t.min < 945 && regime !== "-") {   // fades need dealers dampening moves: skipped in negative GEX
            const lvls = [...(G0.posNodes || []).map((k) => ["positive-gamma node " + k, k]), ...keyLevels.filter(([, v]) => v != null)];
            const b = rth[rth.length - 1], pb = rth[rth.length - 2];
            const hit = b && lvls.find(([, v, z]) => { const tz = Math.max(z || 0, D.atr * 0.03); return (killDir === "bear" ? b.high >= v - tz && b.close < v && pb && pb.close < v : b.low <= v + tz && b.close > v && pb && pb.close > v) && Math.abs(v - c0) <= D.atr * 0.08 + tz; });
            const ranAgainst = rth.length > 30 && (killDir === "bear" ? c0 > rth[rth.findIndex((x) => x.t.min >= 930)]?.close : c0 < rth[rth.findIndex((x) => x.t.min >= 930)]?.close);
            if (hit && ranAgainst) {
              const up = killDir === "bull", lvl = hit[1];
              found.push({
                kind: "setup", sym, key: `eodfade:${t.date}`, once: true, color: up ? COLORS.bull : COLORS.bear,
                track: { dir: killDir, entry: r2(c0), stop: r2(up ? b.low - D.atr * 0.03 : b.high + D.atr * 0.03), target: pin != null && (up ? pin > c0 : pin < c0) ? pin : null, needTrigger: false },
                noTradeWhy: "EOD framework is new: logged and measured before the paper account trades it",
                title: `🔁 EOD FAKEOUT FADE ${up ? "CALLS ▲" : "PUTS ▼"} · SPX rejected ${hit[0]} ${r2(lvl)}`,
                text: `Into the close SPX ran the opposite way of the likely kill and is rejecting ${hit[0]} ${r2(lvl)}: the early fakeout. Fade it toward the pin ${pin ?? "—"}.${regime === "+" ? " Positive GEX: dealers sell rips / buy dips, fades usually hold." : ""}${gexAgree === false ? " ⚠ GEX follow/fade call points the other way." : ""} ITM/ATM 0DTE${idea(list, killDir, 0.6) ? ` e.g. ${idea(list, killDir, 0.6)}` : ""}.
${riskTxt}`,
              });
            }
          }
          // the real shake (final 20 minutes): pin, path to it, ATM/ITM contract
          if (t.min >= 940 && t.min <= 947 && pin != null) {
            const toPin = regime === "-" && gexDir ? gexDir : pin > c0 ? "bull" : "bear";
            const shakeTgt = regime === "-" && gexDir ? wallTo(gexDir) ?? null : pin;
            found.push({
              kind: "setup", sym, key: `eodshake:${t.date}`, once: true, color: COLORS.star,
              track: { dir: toPin, entry: r2(c0), stop: r2(toPin === "bull" ? c0 - D.atr * 0.1 : c0 + D.atr * 0.1), target: shakeTgt != null && (toPin === "bull" ? shakeTgt > c0 : shakeTgt < c0) ? shakeTgt : null, needTrigger: false },
              noTradeWhy: "EOD framework is new: logged and measured before the paper account trades it",
              title: `🗡️ FINAL 20 · the real shake · pin ${pin} · SPX ${r2(c0)}`,
              text: (regime === "-" && gexDir
                ? `**Negative GEX:** dealers amplify, so pins tend to break. Follow the day ${gexDir === "bull" ? "UP" : "DOWN"} toward the ${gexDir === "bull" ? "call" : "put"} wall ${shakeTgt ?? "—"} rather than fading to the pin ${pin}.`
                : `Gamma is shifting; the pin usually solidifies in the last 10 minutes. Likely pin **${pin}**${G0.growing != null ? " (strike gaining gamma)" : ""}, ${Math.abs(Math.round(pin - c0))} pts ${toPin === "bull" ? "above" : "below"}.${regime === "+" ? " Positive GEX: pins hold." : ""}`)
                + `
${tax.length ? `Top contracts: ${LB.top.slice(0, 3).map((c) => `${c.label} ${Math.round(c.vol / 1000)}k${c.vol >= 100000 ? " (100k+: often finishes ITM)" : " (under 100k: usually killed)"}`).join(" · ")}` : "Board empty: trade the path to the pin."}`
                + `
**How:** hold the fade, or trade the path to the pin with ATM/ITM${idea(list, toPin, 0.6) ? ` (e.g. ${idea(list, toPin, 0.6)})` : ""}: extrinsic value burns fast, ITM can cash-settle. Watch for a reversal in the last 1-2 minutes.`
                + `
${riskTxt}`,
            });
          }
          // remember the plan; the 4:10 run scores it against the close (pin error, did the tax list die)
          if (!dry && t.min >= 940 && !st.eodSaved) { st.eodSaved = true; await writeJSON(env, "eod:plan:" + t.date, { at: hhmm(t.min), spx: r2(c0), killDir, victim: victim && victim.label, tax: tax.map((c) => ({ label: c.label, strike: c.strike, type: c.type, vol: c.vol })), pin, maxPain: LB.maxPain, growing: G0.growing ?? null, walls, regime, flip: GX.flip ?? null, dayMv: r2(dayMv), gexDir, gexAgree }); }
        }
      }

      // ---- momentum (not on choppy days) ----
      if (rth.length >= 10 && !choppy) {
        const levels = [
          ["ORB high", intra.orbh, "bull"], ["ORB low", intra.orbl, "bear"], ["yesterday's high", D.pdh, "bull"], ["yesterday's low", D.pdl, "bear"],
          ["ATR call trigger", lv["+0.236"], "bull"], ["ATR put trigger", lv["-0.236"], "bear"], ["ATR upper midrange", lv["+0.618"], "bull"], ["ATR lower midrange", lv["-0.618"], "bear"],
        ];
        for (const [name, lvl, dir] of levels) {
          if (lvl == null) continue;
          const broke = dir === "bull" ? c3 <= lvl && c0 > lvl : c3 >= lvl && c0 < lvl;
          if (!broke || scalpDir !== dir || !(vwap == null || (dir === "bull" ? c0 > vwap : c0 < vwap)) || !(surge == null || surge >= 2)) continue;
          const next = Object.values(lv).filter((v) => (dir === "bull" ? v > c0 : v < c0)).sort((x, y) => (dir === "bull" ? x - y : y - x))[0];
          found.push({
            kind: "momentum", sym, key: `mom:${sym}:${name}`, once: true, color: COLORS[dir],
            track: { dir, entry: c0, stop: lvl, target: next ?? null },
            title: `🚀 MOMENTUM ${show(sym)} ${dir === "bull" ? "CALLS" : "PUTS"}: broke ${name}`,
            text: `${show(sym)} ${r2(c0)} broke ${name} ${r2(lvl)}${surge ? ` on ${surge.toFixed(1)}× volume` : ""}, ${dir === "bull" ? "above" : "below"} VWAP ${vwap ?? "—"}, 3m cloud ${dir === "bull" ? "bullish" : "bearish"}, 10m cloud ${rib10 ? rib10.state : "—"}, 10m phase ${osc10 ? osc10.value : "—"}.`
              + `\nNext ATR level ${next ?? "—"} · invalid back ${dir === "bull" ? "below" : "above"} ${r2(lvl)}${idea(list, dir) ? `\nContract idea: ${show(sym)} ${idea(list, dir)}` : ""}`,
          });
        }
      }

      // ---- Phase Oscillator flip out of oversold/overbought (10m, day mode) near a key level; squeeze firing ----
      const near = (tol) => keyLevels.filter(([, v]) => v != null && Math.abs(v - c0) <= tol).sort((a, b) => Math.abs(a[1] - c0) - Math.abs(b[1] - c0))[0];
      if (osc10 && osc10.cross) {
        const dir = osc10.flip.startsWith("oversold") ? "bull" : "bear";
        const lvlNear = near(D.atr * 0.1);
        found.push({
          kind: "phase", sym, key: `flip:${sym}:${dir}:${Math.floor(now / 600000)}`, once: true, color: COLORS[dir],
          track: { dir, entry: c0, stop: dir === "bull" ? c0 - D.atr * 0.15 : c0 + D.atr * 0.15, target: dir === "bull" ? c0 + D.atr * 0.3 : c0 - D.atr * 0.3 },
          title: `🔄 PHASE ${show(sym)}: ${osc10.cross} (10m)`,
          text: `Phase Oscillator ${osc10.prev} → ${osc10.value}${lvlNear ? `, at ${lvlNear[0]} ${r2(lvlNear[1])}` : ""}. 10m cloud ${rib10 ? rib10.state : "—"}, 3m cloud ${rib3 ? rib3.state : "—"}.`
            + `\n${show(sym)} ${r2(c0)} · wait for a 3m candle confirmation${idea(list, dir) ? `\nContract idea: ${show(sym)} ${idea(list, dir)}` : ""}`,
        });
      }
      // PDF 8/9 "5+ red dots" tested: on SPY TTM 10m it helped (+0.16R vs −0.06R), but on the bot's own Saty compression it hurt
      // (5+ bars: 15 replay results −0.27R vs +0.03R for all), so every compression fire is kept; the bar count is shown.
      const sqLen = osc10 && osc10._track ? (() => { let n = 0; for (let k = osc10._track.length - 2; k >= 0 && osc10._track[k] === 1; k--) n++; return n; })() : 0;
      if (osc10 && osc10.squeezeFired && side(rib10)) {
        const dir = side(rib10);
        found.push({
          kind: "phase", sym, key: `squeeze:${sym}:${Math.floor(now / 600000)}`, once: true, color: COLORS[dir],
          track: { dir, entry: c0, stop: dir === "bull" ? c0 - D.atr * 0.15 : c0 + D.atr * 0.15, target: dir === "bull" ? c0 + D.atr * 0.3 : c0 - D.atr * 0.3 },
          title: `🗜️ SQUEEZE FIRED ${show(sym)} ${dir === "bull" ? "UP" : "DOWN"} (10m)`,
          text: `Compression of ${sqLen} bars (10m) just ended with the 10m cloud ${rib10.state}; phase ${osc10.value}. ${show(sym)} ${r2(c0)}, VWAP ${vwap ?? "—"}.`,
        });
      }

      // ---- Compression Bangerz: 10m close breaks out of the compression box ----
      const B = T10.box;
      if (B && T10.lastClose != null && T10.prevClose != null) {
        const up = T10.prevClose <= B.high && T10.lastClose > B.high, dn = T10.prevClose >= B.low && T10.lastClose < B.low;
        if (up || dn) {
          const dir = up ? "bull" : "bear";
          found.push({
            kind: "phase", sym, key: `box:${sym}:${B.from}:${dir}`, once: true, color: COLORS[dir],
            title: `📦 COMPRESSION BREAKOUT ${show(sym)} ${up ? "UP" : "DOWN"} (10m)`,
            track: { dir, entry: T10.lastClose, stop: B.mid, target: null },
            text: `10m closed ${T10.lastClose} ${up ? "above" : "below"} the compression box ${B.low}–${B.high} (mid ${B.mid}). 10m cloud ${rib10 ? rib10.state : "—"}, phase ${osc10 ? osc10.value : "—"}.${idea(list, dir) ? `
Contract idea: ${show(sym)} ${idea(list, dir)}` : ""}`,
          });
        }
      }

      // ---- SPX scalp setups (your list): 1m/3m divergence, 1m/3m compression breakouts, Eye of Sauron, LB max pain ----
      if (sym === "$SPX") {
        const b1 = rows.filter((c) => c.t.min >= OPEN - 60);
        const o1 = phaseOsc(b1), o3 = osc3;
        for (const [tf, bars, o] of [["1m", b1, o1], ["3m", b3, o3]]) {
          if (!o) continue;
          const dv = divergence(bars, o._osc);
          // PDF 4: divergences that start out in the accumulation/distribution or extreme zone (past ±61.8) are reversals; inside ±61.8
          // they are mostly pullbacks. Replay: 3m inside ±61.8 −0.21R (46) vs past it +0.02R (29); 1m +0.19R inside vs ~+1.1R past (8).
          const zoneX = dv && dv.o1 != null && Math.abs(dv.o1) >= 61.8;
          if (dv && (tf !== "1m" || side(rib3) === dv.dir)) found.push({
            kind: "setup", sym, key: `div:${tf}:${dv.at}`, once: true, color: COLORS[dv.dir],
            track: { dir: dv.dir, entry: c0, stop: dv.dir === "bull" ? c0 - D.atr * 0.15 : c0 + D.atr * 0.15, target: null },
            ...(tf === "3m" && !zoneX ? { noTradeWhy: "3m divergence inside the ±61.8 zone (a pullback, not a reversal): watch only" } : {}),
            title: `📐 SPX ${tf} ${dv.dir === "bull" ? "BULLISH" : "BEARISH"} DIVERGENCE${zoneX ? " · from the extreme zone" : ""}`,
            text: `${dv.text}. SPX ${r2(c0)}. Oscillator started at ${dv.o1 != null ? Math.round(dv.o1) : "—"} (${zoneX ? "past ±61.8: reversal odds better" : "inside ±61.8: more likely just a pullback"}). Look for a ${tf === "1m" ? "1m" : "3m"} candle confirmation at a level.`,
          });
          const bx = compressionBox(bars, o._track);
          const lc = bars.at(-1), pc = bars.at(-2);
          if (bx && lc && pc && ((pc.close <= bx.high && lc.close > bx.high) || (pc.close >= bx.low && lc.close < bx.low)) && (tf !== "1m" || side(rib3) === (lc.close > bx.high ? "bull" : "bear"))) {
            const up = lc.close > bx.high;
            found.push({
              kind: "setup", sym, key: `cbox:${tf}:${bx.from}:${up}`, once: true, color: up ? COLORS.bull : COLORS.bear,
              track: { dir: up ? "bull" : "bear", entry: lc.close, stop: bx.mid, target: null },
              title: `📦 SPX ${tf} COMPRESSION BREAKOUT ${up ? "UP" : "DOWN"}`,
              text: `${tf} closed ${r2(lc.close)} ${up ? "above" : "below"} the compression box ${bx.low}–${bx.high}.`,
            });
          }
        }
        if (GX && GX.eye && Math.abs(c0 - GX.eye.strike) / c0 <= 0.0015) found.push({
          kind: "setup", sym, key: `eye:${GX.eye.strike}`, cooldown: 30, color: COLORS.big,
          title: `👁️ EYE OF SAURON ${GX.eye.strike} nearby`,
          text: `Big negative-gamma node ${GX.eye.strike} (GEX ${money(GX.eye.gex)}), SPX ${r2(c0)}: magnet first, then often a violent rejection. Wait for the reaction candle.`,
        });
        if (GX && GX.lb && GX.lb.maxPainZone && t.min >= 950 && t.min <= 955) found.push({
          kind: "setup", sym, key: `maxpain:${t.date}`, once: true, color: COLORS.star,
          title: `🎯 LB max pain into the close: ${GX.lb.maxPainZone.low}–${GX.lb.maxPainZone.high}`,
          text: `Spot range that pays the leaderboard's in-the-money holders the least (best ${GX.lb.maxPain}). SPX ${r2(c0)}.`
            + `\n**How to trade it:**`
            + `\n• Price is often pulled toward this zone in the last 10 minutes; big GEX nodes and charm add to the pull.`
            + `\n• ${c0 > GX.lb.maxPainZone.high ? "SPX is above the zone: favor puts / take call profits now" : c0 < GX.lb.maxPainZone.low ? "SPX is below the zone: favor calls / take put profits now" : "SPX is inside the zone: expect a pin; take profits, avoid new 0DTE trades"}.`
            + `\n• Don't hold a 0DTE position against the pull; exit by 3:59.`,
        });
        // ---- GEX PLAYS during the day (SPX, 3m closes, 9:45-3:30), scored and posted; not paper traded until measured ----
        //  flip cross   = the regime changes: above the flip dealers dampen (fade extremes), below they amplify (follow breaks)
        //  wall break   = NEGATIVE GEX: a 3m close through the put / call wall tends to run (follow it)
        //  wall reject  = POSITIVE GEX: a 3m bar tags the call / put wall and closes back inside (fade it toward the flip)
        if (sym === "$SPX" && GX && t.min >= 585 && t.min < 930) {
          const g3 = aggregate(rth, 3).filter((b) => b.datetime + 180000 <= now);
          const a3 = g3.at(-1), p3 = g3.at(-2), rg = gexReg(c0), tz = D.atr * 0.03;
          const nextLv = (dir, from) => Object.values(lv).filter((v) => (dir === "bull" ? v > from : v < from)).sort((x, y) => (dir === "bull" ? x - y : y - x))[0] ?? null;
          const play = (key, dir, title, text, stop, target) => found.push({
            kind: "setup", sym, key, once: true, color: dir === "bull" ? COLORS.bull : COLORS.bear,
            track: { dir, entry: r2(c0), stop: r2(stop), target: target != null ? r2(target) : null, needTrigger: false },
            noTradeWhy: "GEX intraday play: measured before the paper account trades it", title, text });
          if (a3 && p3) {
            const F = GX.flip;
            if (F != null && ((p3.close < F && a3.close >= F) || (p3.close > F && a3.close <= F))) {
              const upX = a3.close >= F;
              found.push({ kind: "phase", sym, key: `gexflip:${upX}:${Math.floor(now / 1800000)}`, once: true, color: COLORS.star,
                title: `🧲 GEX REGIME ${upX ? "POSITIVE" : "NEGATIVE"} · SPX ${upX ? "back above" : "fell below"} the gamma flip ${F}`,
                text: upX ? "Dealers now long gamma: they sell rips and buy dips. Expect chop and pins; fade the extremes, take profits faster."
                          : "Dealers now short gamma: they sell into drops and buy into rips. Moves can run; follow breaks, don't fade, size down." });
            }
            const PW = GX.putWall, CW = GX.callWall;
            if (rg === "-" && PW != null && p3.close >= PW && a3.close < PW)
              play(`gexbreak:${t.date}:bear`, "bear", `💥 GEX WALL BREAK PUTS ▼ · SPX closed below the put wall ${PW}`,
                `Negative GEX: dealers short gamma sell into the drop, so a break of the put wall tends to run. **Follow it.** Stop back above ${r2(PW + tz)} · target ${nextLv("bear", c0) ?? "next level"}.`,
                PW + tz, nextLv("bear", c0));
            if (rg === "-" && CW != null && p3.close <= CW && a3.close > CW)
              play(`gexbreak:${t.date}:bull`, "bull", `💥 GEX WALL BREAK CALLS ▲ · SPX closed above the call wall ${CW}`,
                `Negative GEX: dealers short gamma buy into the rip, so a break of the call wall tends to run. **Follow it.** Stop back below ${r2(CW - tz)} · target ${nextLv("bull", c0) ?? "next level"}.`,
                CW - tz, nextLv("bull", c0));
            if (rg === "+" && CW != null && a3.high >= CW - tz && a3.close < CW && a3.close < a3.open)
              play(`gexreject:${t.date}:bear`, "bear", `🧱 GEX WALL REJECTION PUTS ▼ · SPX rejected the call wall ${CW}`,
                `Positive GEX: dealers long gamma sell into the rally at the call wall. **Fade it** toward the flip ${F ?? "—"}. Stop above ${r2(a3.high + tz)}.`,
                a3.high + tz, F != null && F < c0 ? F : nextLv("bear", c0));
            if (rg === "+" && PW != null && a3.low <= PW + tz && a3.close > PW && a3.close > a3.open)
              play(`gexreject:${t.date}:bull`, "bull", `🧱 GEX WALL REJECTION CALLS ▲ · SPX held the put wall ${PW}`,
                `Positive GEX: dealers long gamma buy the dip at the put wall. **Fade it** toward the flip ${F ?? "—"}. Stop below ${r2(a3.low - tz)}.`,
                a3.low - tz, F != null && F > c0 ? F : nextLv("bull", c0));
          }
        }
        // ---- LB SHAKEOUT INCOMING: spot the shakeout BEFORE it starts ----
        // A crowded top-5 leaderboard contract (holders 15%+ in profit vs its own VWAP) plus at least 3 of 4 warning signs:
        //   stretched  price far from the 3m 21 EMA (>= 0.12 ATR) or the 3m Phase Oscillator past +/-61.8 on the crowd's side
        //   stalling   the 3m oscillator turning back (value below the previous bar) or the last 3m bar closing against the crowd
        //   at a wall  a resistance (calls crowd) / support (puts crowd) within 0.05 ATR: GEX wall, gamma node or key level
        //   flow fades no fresh volume spike on the crowd's side in the last ~5 minutes
        // The expected shakeout runs AGAINST the crowd (calls crowded -> dip); scored as a short trade toward the 3m 21 EMA,
        // watch-only (the data collector trades it) until it has a record.
        if (sym === "$SPX" && GX && GX.lb && GX.lb.top && t.min >= OPEN + 15 && t.min < CLOSE - 20 && rib3 && osc3 && b3.length > 2) {
          const F = GX.lb.flow || {}, G0 = GX.lb.gamma0 || {}, tolW = D.atr * 0.05, e21 = rib3.ema[21], last3 = b3[b3.length - 1];
          // one alert per crowded SIDE (several crowded puts = one put crowd), led by the most crowded contract
          for (const side of ["C", "P"]) {
            const crowd = GX.lb.top.slice(0, 5).filter((x) => x.type === side && x.pnlPct >= 15).sort((x, y) => y.pnlPct - x.pnlPct);
            if (!crowd.length) continue;
            const c = crowd[0], calls = side === "C", sgn = calls ? 1 : -1;
            const stretched = (c0 - e21) * sgn >= D.atr * 0.12 || (calls ? osc3.value >= 61.8 : osc3.value <= -61.8);
            const stalling = (calls ? osc3.value < osc3.prev : osc3.value > osc3.prev) || (calls ? last3.close < last3.open : last3.close > last3.open);
            const walls = [[calls ? "call wall" : "put wall", calls ? GX.callWall : GX.putWall],
              ...(calls ? (G0.posNodes || []).map((k) => ["gamma node", k]) : (G0.negNodes || []).map((k) => ["gamma node", k])),
              ...keyLevels.filter(([, v]) => v != null)].filter(([, v]) => v != null && (calls ? v >= c0 - tolW && v - c0 <= tolW * 2 : v <= c0 + tolW && c0 - v <= tolW * 2));
            const atWall = walls[0] || null;
            const fading = calls ? !F.callSpike : !F.putSpike;
            const signs = [stretched && "stretched", stalling && "momentum stalling", atWall && `at ${atWall[0]} ${r2(atWall[1])}`, fading && "crowd's flow fading"].filter(Boolean);
            if (signs.length < 3) continue;
            const dir = calls ? "bear" : "bull";
            // no shakeout against a crowd that has the trend AND negative GEX behind it (11/16: trend-down day, -GEX: put crowds
            // were right all day, 0 of 4 "incoming" pops came). Not posted; the data collector still measures it.
            const tdS = st.trendDay && st.trendDay.$SPX && st.trendDay.$SPX.active ? st.trendDay.$SPX.dir : null;
            const crowdTrendNeg = tdS === (calls ? "bull" : "bear") && gexReg(c0) === "-";
            const stop = calls ? Math.max(last3.high, c0) + D.atr * 0.03 : Math.min(last3.low, c0) - D.atr * 0.03;
            const tgt = (e21 - c0) * sgn < 0 ? e21 : calls ? c0 - D.atr * 0.1 : c0 + D.atr * 0.1;
            found.push({
              kind: "setup", sym, key: `lbinc:${side}:${t.date}:${Math.floor(now / 1800000)}`, once: true, color: COLORS.big,
              track: { dir, entry: r2(c0), stop: r2(stop), target: r2(tgt), needTrigger: false },
              // the picture shows THIS move: the expected dip/pop to the 3m 21 EMA, the crowded contracts highlighted
              pic: { hl: crowd.map((x) => x.label).join(","), mv: `Expected ${calls ? "DIP" : "POP"} → ${r2(tgt)}${(e21 - c0) * sgn < 0 ? " (3m 21 EMA)" : ""}` },
              noTradeWhy: "LB shakeout incoming: watch only until it has a record (the data collector trades it)",
              title: `⚠️ LB SHAKEOUT INCOMING: SPX ${crowd.map((x) => `${x.label} +${x.pnlPct}%`).join(", ")} (${calls ? "calls" : "puts"} crowded)`,
              text: `**Expect a ${calls ? "DIP" : "POP"} against the ${calls ? "call" : "put"} holders soon.** ${signs.length}/4 warning signs: ${signs.join(" · ")}.`
                + `\nSPX ${r2(c0)} · #${GX.lb.top.indexOf(c) + 1} on the leaderboard, ${Math.round(c.vol / 1000)}k traded, last $${c.last} vs VWAP $${c.vwap}`
                + `\n**Play it:** quick ${calls ? "puts" : "calls"} toward the 3m 21 EMA ${r2(e21)} (stop ${r2(stop)}), or wait for the shakeout to finish and buy the crowd's side (${calls ? "calls" : "puts"}) on a reversal candle at support.`
                + (crowdTrendNeg ? `\n⚠️ **Low odds today:** trend mode ${calls ? "up" : "down"} and negative GEX are on the crowd's side; the crowd may simply be right (11/16: 0 of 4 such pops came). Size down or wait.` : ""),
            });
          }
        }
        // LB shakeout watch: a top-5 leaderboard contract is 20%+ above its VWAP, so its holders are likely to be shaken out first
        if (GX && GX.lb && GX.lb.top && t.min >= OPEN + 15 && t.min < CLOSE - 20) {
          for (const c of GX.lb.top.slice(0, 5).filter((x) => x.shakeout)) {
            const calls = c.type === "C";
            const stackL = keyLevels.filter(([, v]) => v != null && (calls ? v < c0 : v > c0)).sort((a, b) => (calls ? b[1] - a[1] : a[1] - b[1])).slice(0, 3);
            const stack = stackL.map(([n, v]) => `${n} ${r2(v)}`);
            const rg = gexReg(c0);
            const regime = rg === "+" ? "positive GEX (dealers dampen): shakeouts usually stay shallow" : rg === "-" ? "negative GEX (dealers amplify): shakeouts can run deeper, size down" : null;
            found.push({
              kind: "setup", sym, key: `lbshake:${c.label}:${t.date}`, once: true, color: COLORS.big,
              // picture: the shakeout the crowd is likely to get, from SPX now into the first level of the stack
              pic: { dir: calls ? "bear" : "bull", e: r2(c0), t: stackL[0] ? r2(stackL[0][1]) : "", hl: c.label,
                mv: stackL[0] ? `Expected ${calls ? "DIP" : "POP"} → ${stackL[0][0]} ${r2(stackL[0][1])}` : `Expected ${calls ? "DIP" : "POP"} against the ${calls ? "call" : "put"} holders` },
              title: `🏁 LB SHAKEOUT WATCH: SPX ${c.label} +${c.pnlPct}% vs VWAP (${calls ? "calls" : "puts"} crowded)`,
              text: `#${GX.lb.top.indexOf(c) + 1} on the leaderboard · last $${c.last} vs VWAP $${c.vwap} · SPX ${r2(c0)}${regime ? `\n${regime}` : ""}`
                + `\n**How to trade it:**`
                + `\n1. Expect a **${calls ? "dip" : "pop"}** against the ${calls ? "call" : "put"} holders first, into: ${stack.join(" · ") || "the next key level"}.`
                + `\n2. At that level wait for a 1m/3m reversal candle (engulfing, pin bar, false break).`
                + `\n3. Enter **${calls ? "calls" : "puts"}** (the crowd's direction); stop just beyond the shakeout's ${calls ? "low" : "high"}.`
                + `\n4. Targets: next big GEX node, then the ${calls ? "call wall" + (GX.callWall ? " " + GX.callWall : "") : "put wall" + (GX.putWall ? " " + GX.putWall : "")}. Bank half at target 1, trail the rest.`
                + `\n5. If the level breaks and a candle closes through it, it can turn into a reversal: only trade the other way after a confirming candle and the cloud turning.`
                + `\nThe ⭐ A/A+ cards mark "LB shakeout" when this lines up.`,
            });
          }
        }
      }

      // ---- your plan for this ticker (an SPX|SPY plan is tracked on SPY prices, under SPX) ----
      const P = plans[sym] && resolvePlan(plans[sym].plan, L, ratio);
      const ps = (st.planSt[sym] = st.planSt[sym] || {});
      let planSide = null;
      if (P && rth.length) {
        const spxPlan = sym === "SPY" && (P.spxCall || P.spxPut);
        const name = spxPlan ? "SPX" : show(sym);
        const asSpx = (v) => (spxPlan && ratio ? ` (SPX ~${Math.round(v * ratio)})` : "");
        const contract = async (dir) => {
          if (spxPlan) return spxContract(schwab, token, t.date, dir === "bull" ? P.spxCall : P.spxPut, dir === "bull" ? "CALL" : "PUT");
          const o = posted(list, dir === "bull" ? P.callTrigger : P.putTrigger, dir === "bull" ? "CALL" : "PUT");
          return o ? { text: `${name} ${fmtC(o)}`, c: cobj(o, sym) } : null;
        };
        planSide = P.callTrigger != null && c0 > P.callTrigger ? "bull" : P.putTrigger != null && c0 < P.putTrigger ? "bear" : null;
        for (const [dir, trig] of [["bull", P.callTrigger], ["bear", P.putTrigger]]) {
          if (trig == null) continue;
          // in play = price through the key level (Saty Day call / put trigger) AND the ribbon reclaimed / lost (price on that side of the 10m 21 EMA)
          const e21 = rib10 && rib10.ema ? rib10.ema[21] : null;
          const through = dir === "bull" ? c0 > trig : c0 < trig, ribOK = e21 == null || (dir === "bull" ? c0 >= e21 : c0 <= e21);
          const crossed = through && ribOK && t.min >= OPEN + 1;
          if (crossed && !ps[dir]) {
            ps[dir] = { at: now, trig };
            let cc = await contract(dir);
            if (cc && cc.c) { const adj = await adjustContract(cc.c, dir, () => listFor(cc.c, dir)); cc = { text: cc.text + adj.note, c: adj.c }; }
            const c = cc && cc.text;
            found.push({
              kind: "plan", sym, key: `plan:${sym}:${dir}`, once: true, color: COLORS[dir], contract: (cc && cc.c) || undefined,
              track: { dir, entry: c0, stop: dir === "bull" ? trig * 0.9985 : trig * 1.0015, target: null },
              title: `🗺️ ${dir === "bull" ? "CALLS" : "PUTS"} IN PLAY: ${show(sym)} ${dir === "bull" ? "broke above" : "lost"} ${trig}${asSpx(trig)} with the ribbon ${dir === "bull" ? "reclaimed" : "lost"} · your ${dir === "bull" ? (P.spxCall ? "SPX " + P.spxCall + "c" : P.callStrike + "c") : (P.spxPut ? "SPX " + P.spxPut + "p" : P.putStrike + "p")}`,
              text: `${show(sym)} ${r2(c0)}, ${dir === "bull" ? "above" : "below"} your trigger. VWAP ${vwap ?? "—"}, 3m cloud ${rib3 ? rib3.state : "—"}, 10m cloud ${rib10 ? rib10.state : "—"}, options flow ${money(net30)} net ${net30 >= 0 ? "bullish" : "bearish"} (30 min).${c ? `\nYour contract: ${c}` : ""}`,
            });
          }
          const back = dir === "bull" ? c0 < trig * 0.9985 : c0 > trig * 1.0015;
          if (ps[dir] && !ps[dir].failed && back) {
            ps[dir].failed = now;
            found.push({
              kind: "plan", sym, key: `planfail:${sym}:${dir}`, once: true, color: COLORS.big,
              title: `⚠️ ${name} ${dir === "bull" ? "call" : "put"} trigger ${trig} FAILED`,
              text: `${show(sym)} back ${dir === "bull" ? "below" : "above"} ${trig} at ${r2(c0)}. Protect open trades from this trigger.`,
            });
          }
        }
        for (const [i, s] of P.scenarios.entries()) {
          if (!s.dir || s.level == null) continue;
          const sk = `scn${i}`;
          const beyond = s.dir === "bull" ? c0 > s.level : c0 < s.level;
          if (beyond && !ps[sk]) {
            ps[sk] = { at: now, hit: [] };
            // your scenario is a trade: your posted contract, entry now, stop back through the scenario's level, target 1 = its first target
            // (11/16: the put scenario set up at 10:04 and reached -1 ATR at 10:25, but carried no entry/stop so nothing could trade it)
            let cs = await contract(s.dir);
            if (cs && cs.c) { const adj = await adjustContract(cs.c, s.dir, () => listFor(cs.c, s.dir)); cs = { text: cs.text + adj.note, c: adj.c }; }
            const t1 = (s.targets || []).find((x) => x.price != null && (s.dir === "bull" ? x.price > c0 : x.price < c0));
            found.push({
              kind: "plan", sym, key: `plan:${sym}:${sk}`, once: true, color: COLORS[s.dir], contract: (cs && cs.c) || undefined,
              track: { dir: s.dir, entry: c0, stop: s.dir === "bull" ? s.level * 0.9985 : s.level * 1.0015, target: t1 ? t1.price : null },
              title: `🗺️ ${name} scenario set up: ${s.dir === "bull" ? "▲" : "▼"} ${s.dir === "bull" ? "above" : "below"} ${s.level}${asSpx(s.level)}`,
              text: `"${s.text.slice(0, 180)}"\nTargets: ${s.targets.map((x) => `${x.label} ${x.price ?? "?"}`).join(" › ") || "—"}`,
            });
          }
          if (ps[sk]) s.targets.forEach((x, j) => {
            if (x.price == null || ps[sk].hit.includes(j)) return;
            const hit = s.dir === "bull" ? price >= x.price : price <= x.price;
            if (!hit) return;
            ps[sk].hit.push(j);
            found.push({
              kind: "plan", sym, key: `plantgt:${sym}:${sk}:${j}`, once: true, color: COLORS.star,
              title: `🎯 ${name} target ${j + 1} reached: ${x.label} ${x.price}${asSpx(x.price)}`,
              text: j === 0 ? "Target 1: bank half, move the runner's stop to +30% and let it trail." : `Target ${j + 1}: tighten the runner's trail or take it.`,
            });
          });
        }
      }

      // ---- ⭐ confluence: Candlestick Bible pattern at a Saty level + everything else ----
      const bars3 = aggregate(rth, 3).filter((b) => b.datetime + 180000 <= now);
      for (const pat of patterns(bars3)) {
        const at = atLevel(pat, keyLevels, D.atr * 0.05);
        if (!at) continue;
        const dir = pat.dir;
        const checks = [
          ["Candlestick: " + pat.name + " (3m)", true, 20],
          [`Saty/key level: ${at.name} ${r2(at.v)}`, true, 20],
          [`3m Saty cloud ${rib3 ? rib3.state : "—"} (scalp)`, side(rib3) === dir, 10],
          [`10m Saty cloud ${rib10 ? rib10.state : "—"} (day)`, side(rib10) === dir, 10],
          [`Phase Oscillator 10m ${osc10 ? osc10.value + " " + osc10.zone : "—"}${osc10 && osc10.compression ? ", in compression" : ""}`,
            osc10 ? (osc10.flip ? osc10.flip.startsWith("oversold") === (dir === "bull") : dir === "bull" ? osc10.value < 61.8 : osc10.value > -61.8) : null, 10],
          [`VWAP ${vwap ?? "—"}: price ${c0 > (vwap ?? c0) ? "above" : "below"}`, vwap != null && (dir === "bull" ? c0 > vwap : c0 < vwap), 10],
          [`Volume ${surge ? surge.toFixed(1) + "× normal" : "n/a"}`, surge == null ? null : surge >= 1.5, 10],
          ...(() => { const vs = volumeStack(pat.bar); return vs ? [[`Volume Stack: ${vs.buy}% buyers / ${vs.sell}% sellers`, dir === "bull" ? vs.buy >= 55 : vs.sell >= 55, 10]] : []; })(),
          [`Hourly 20/21 cloud ${T10.cloudH || "—"} · daily ${D.cloudD || "—"}`, T10.cloudH ? T10.cloudH === (dir === "bull" ? "up" : "down") : null, 10],
          [`Room left: ${dtr ?? "—"}% of the daily ATR used`, dtr == null ? null : dtr < 90, 10],
          [`VIX 10m ${st.vix10 ? st.vix10.last + " (" + (st.vix10.last < st.vix10.prev ? "falling" : "rising") + "), cloud " + (st.vix10.rib ? st.vix10.rib.state : "—") : "—"}`, vixAgrees(dir), 10],
          ...(GX && GX.lb && (sym === "$SPX" || sym === "SPY") ? (() => {
            const sh = GX.lb.top.slice(0, 5).filter((c) => c.shakeout && (dir === "bull" ? c.type === "C" : c.type === "P"));
            return [[`LB shakeout: ${sh.length ? sh.map((c) => `${c.label} +${c.pnlPct}% vs VWAP`).join(", ") : "none on this side"}`, sh.length ? true : null, 10]];
          })() : []),
          [`Chop: ${choppy ? "⚠ choppy" : "trending"} (CHOP ${T10.chop ?? "—"}, ${crosses} VWAP crosses/hr)`, !choppy, 10],
          [`Options flow (30 min): ${money(net30)} net ${net30 >= 0 ? "bullish" : "bearish"}`, dir === "bull" ? net30 >= FLOW_STRONG(sym) : -net30 >= FLOW_STRONG(sym), 20],
          [P ? `Your plan: ${planSide ? (planSide === "bull" ? "call side active" : "put side active") : "between your triggers"}` : "Your plan: none for " + show(sym), P ? planSide === dir : null, 10],
        ];
        let score = checks.reduce((s, [, ok, pts]) => s + (ok ? pts : 0), 0);
        // volume unknown (SPX) or no plan: scale the score instead of punishing it
        const possible = checks.reduce((s, [, ok, pts]) => s + (ok === null ? 0 : pts), 0);
        score = Math.round((score / possible) * 100);
        const against = P && planSide && planSide !== dir;
        const grade = score >= 85 && !(against && score < 95) ? "A+" : score >= 70 && !against && !choppy ? "A" : null;
        if (!grade) continue;
        const stop = dir === "bull" ? pat.bar.low : pat.bar.high;
        const next = Object.values(lv).filter((v) => (dir === "bull" ? v > c0 : v < c0)).sort((x, y) => (dir === "bull" ? x - y : y - x))[0];
        const type = dir === "bull" ? "CALL" : "PUT";
        const po = P && (dir === "bull" ? P.callTrigger : P.putTrigger) != null && !(sym === "SPY" && (P.spxCall || P.spxPut)) ? posted(list, dir === "bull" ? P.callTrigger : P.putTrigger, type) : null;
        const cc = P && (dir === "bull" ? P.callTrigger : P.putTrigger) != null
          ? (sym === "SPY" && (P.spxCall || P.spxPut) ? await spxContract(schwab, token, t.date, dir === "bull" ? P.spxCall : P.spxPut, type)
            : po ? { text: `${show(sym)} ${fmtC(po)}`, c: cobj(po, sym) } : null)
          : null;
        if (cc && cc.c) { const adj = await adjustContract(cc.c, dir, () => listFor(cc.c, dir)); cc.text += adj.note; cc.c = adj.c; }
        // no posted contract: the bot's pick (the paper account's style delta for SPX)
        let ccFinal = cc;
        if (!ccFinal) {
          const tgt = sym === "$SPX" && paperStyle && paperStyle.delta ? paperStyle.delta : 0.4, o = ideaO(list, dir, tgt);
          ccFinal = o ? { text: `${show(sym)} ${idea(list, dir, tgt)}`, c: cobj(o, sym) } : null;
        }
        // quick-read card: what to buy, where, then one line of what agrees and one of what doesn't
        const short = (txt) => txt.startsWith("Candlestick") ? null : txt.startsWith("Saty/key level") ? null
          : txt.startsWith("3m Saty") ? "3m cloud" : txt.startsWith("10m Saty") ? "10m cloud" : txt.startsWith("Phase") ? "phase osc"
          : txt.startsWith("VWAP") ? "VWAP" : txt.startsWith("Volume Stack") ? "vol stack" : txt.startsWith("Volume") ? "volume"
          : txt.startsWith("Hourly") ? "1h cloud" : txt.startsWith("Room") ? `room (${dtr ?? "—"}% used)` : txt.startsWith("VIX") ? "VIX"
          : txt.startsWith("LB shakeout") ? "LB shakeout" : txt.startsWith("Chop") ? (choppy ? "chop" : "trending")
          : txt.startsWith("Options flow") ? `flow ${money(net30)}` : txt.startsWith("Your plan") ? "your plan" : txt;
        const yes = checks.filter(([txt, ok]) => ok === true && short(txt)).map(([txt]) => short(txt));
        const no = checks.filter(([txt, ok]) => ok === false && short(txt)).map(([txt]) => short(txt));
        const entryPx = r2(dir === "bull" ? pat.bar.high : pat.bar.low);
        found.push({
          kind: "star", sym, key: `star:${sym}:${pat.bar.datetime}:${dir}`, once: true, color: grade === "A+" ? COLORS.star : COLORS[dir],
          grade, score, contract: (ccFinal && ccFinal.c) || undefined, track: { dir, entry: dir === "bull" ? pat.bar.high : pat.bar.low, stop, target: next ?? null, needTrigger: true },
          title: `${grade === "A+" ? "⭐ A+" : "✅ A"} ${show(sym)} ${dir === "bull" ? "CALLS ▲" : "PUTS ▼"} · ${score}`,
          text: `**Buy:** ${ccFinal ? ccFinal.text : "no contract quote"}`
            + `\n**Entry:** 1m close ${dir === "bull" ? "above" : "below"} **${entryPx}** · **Stop:** ${r2(stop)} · **Target:** ${next ?? "—"}`
            + `\n${pat.name} at ${at.name} ${r2(at.v)} (3m) · expires in 9 min`
            + `\n✓ ${yes.join(" · ") || "—"}`
            + (no.length ? `\n✗ ${no.join(" · ")}` : ""),
        });
      }
      // market context of every signal from this ticker (the learning run compares winners and losers by it)
      const gexSide = (sym === "$SPX" || (sym === "SPY" && ratio)) ? ({ "+": "positive", "-": "negative" }[gexReg(sym === "SPY" ? c0 * ratio : c0)] || null) : null;
      // farthest strike a contract may sit at: +/-1 ATR, or, when SPX is already past it (trend days), the next ATR extension
      // beyond price (11/16: SPX below -1 ATR forced in-the-money $22 puts because nothing could sit past -1 ATR)
      const atrLim = (dir) => {
        const up = dir === "bull", one = lv && lv[up ? "+1" : "-1"];
        if (one == null) return null;
        if (up ? c0 < one : c0 > one) return one;
        const ext = Object.entries(lv).filter(([k, v]) => (up ? k.startsWith("+") : k.startsWith("-")) && Math.abs(+k) > 1 && (up ? v > c0 : v < c0)).map(([, v]) => v);
        return ext.length ? (up ? Math.min(...ext) : Math.max(...ext)) : null;
      };
      for (const f of found) if (f.sym === sym && f.track && f.contract === undefined) {
        // SPX ideas use the paper account's current style delta (it can change when a challenger takes over)
        const tgt = sym === "$SPX" && paperStyle && paperStyle.delta ? paperStyle.delta : 0.4;
        let o = ideaO(list, f.track.dir, tgt);
        // PDF 10 strike sanity check: an OTM strike must be reachable, so at or inside the trade's target and never past ±1 ATR
        // (SPY touches ±1 ATR on only ~16% of days). Otherwise use the nearest strike inside that limit, same expiry.
        const bullF = f.track.dir === "bull";
        const lims = [f.track.target, atrLim(f.track.dir)].filter((v) => v != null && isFinite(v));
        const limit = lims.length ? (bullF ? Math.min(...lims) : Math.max(...lims)) : null;
        if (o && limit != null && (bullF ? o.strikePrice > limit : o.strikePrice < limit)) {
          const alt = list.filter((x) => x.exp === o.exp && x.putCall === o.putCall && x.mark > 0 && x.delta != null && (bullF ? x.strikePrice <= limit : x.strikePrice >= limit))
            .sort((a, b) => (bullF ? b.strikePrice - a.strikePrice : a.strikePrice - b.strikePrice))[0];
          if (alt) { f.text += `\n✔️ Strike check: ${o.strikePrice} was past the target ${r2(limit)}, using ${alt.strikePrice} instead`; o = alt; }
        }
        f.contract = cobj(o, sym);
        if (o) {
          const line = `Contract idea: ${show(sym)} ${idea(list, f.track.dir, tgt)}`;
          if (/Contract idea:[^\n]*/.test(f.text)) f.text = f.text.replace(/Contract idea:[^\n]*/, line);
          else if (!/ontract/.test(f.text)) f.text += "\n" + line;
        }
      }
      // price band on every SPX alert contract (posted, adjusted or the bot's own pick): the paper account buys the result
      if (sym === "$SPX") {
        const band = String(env.CONTRACT_BAND || "5-9").split("-").map(Number);
        for (const f of found) if (f.sym === sym && f.contract && f.track && !f.banded) {
          f.banded = true;
          const o = priceBand(list, f.contract, f.track.dir, band.length === 2 && band.every(isFinite) ? band : null, atrLim(f.track.dir));
          if (!o) continue;
          const old = f.contract;
          f.contract = cobj(o, sym);
          f.text += `\n💵 **Price band $${band[0]}-${band[1]}:** ${f.contract.label} ~ $${r2(o.ask)} (Δ ${Math.abs(o.delta || 0).toFixed(2)}) instead of ${old.label} ~ $${r2(old.ask)}`;
        }
      }
      for (const f of found) if (f.sym === sym && !f.ctx) f.ctx = {
        chop: choppy, gex: gexSide, vix: f.track ? vixAgrees(f.track.dir) : null,
        phase: f.track ? phaseCtx(osc10, f.track.dir) : null,
        phaseD: f.track && st.daily[sym] ? phaseCtx(st.daily[sym].oscD, f.track.dir) : null,
        // Long-term (weekly) and Big picture (monthly) Pivot Ribbon: is the trade with or against it
        ribW: f.track && st.daily[sym] && st.daily[sym].bigW && st.daily[sym].bigW.rib ? (st.daily[sym].bigW.rib === (f.track.dir === "bull" ? "bullish" : "bearish") ? "with" : st.daily[sym].bigW.rib === "mixed" ? "mixed" : "against") : null,
        ribM: f.track && st.daily[sym] && st.daily[sym].bigM && st.daily[sym].bigM.rib ? (st.daily[sym].bigM.rib === (f.track.dir === "bull" ? "bullish" : "bearish") ? "with" : st.daily[sym].bigM.rib === "mixed" ? "mixed" : "against") : null,   // daily Phase Oscillator zone (Time Warp)
        mag7: f.track && (sym === "$SPX" || sym === "SPY") ? mag7Side(f.track.dir) : null,   // Mag 7 breadth with / against the trade   // 10m Phase Oscillator zone from the trade's side
        plan: P ? (planSide && f.track ? (planSide === f.track.dir ? "with" : "against") : "between") : "none",
        // MULTI-TIMEFRAME ATR (user 11/17: 1m entries, 10m plays): the 10m Pivot Ribbon, the 10m Day ATR trigger side, and
        // whether the entry sits on a 1m Scalp level, a 10m Day level, or both (confluence) -> the learning weighs each
        ...(() => {
          if (!f.track) return {};
          const up = f.track.dir === "bull", e = f.track.entry, DD = st.daily[sym];
          const rb = rib10 && rib10.state, rib10c = rb ? (rb === (up ? "bullish" : "bearish") ? "with" : rb === "mixed" ? "mixed" : "against") : null;
          let dayAtr = null, lvl = null;
          if (DD && DD.atrLevels && e != null) {
            const ct = DD.atrLevels["+0.236"], pt = DD.atrLevels["-0.236"];
            dayAtr = e > ct ? (up ? "with" : "against") : e < pt ? (up ? "against" : "with") : "between";
            const scS = sym === "$SPX" && st.scalp && st.scalp.k && st.scalp.k.startsWith(t.date) ? st.scalp : null;
            const near = (L, tol) => Object.entries(L || {}).some(([n, v]) => Math.abs(+n) <= 1.236 && Math.abs(v - e) <= tol);
            const onS = scS ? near(scS.atrLevels, Math.max(1.5, scS.atr * 0.02)) || Math.abs(scS.pc - e) <= Math.max(1.5, scS.atr * 0.02) : false;
            const onD = near(DD.atrLevels, Math.max(1.5, DD.atr * 0.015)) || Math.abs(DD.pdc - e) <= Math.max(1.5, DD.atr * 0.015);
            lvl = onS && onD ? "confluence" : onS ? "scalp" : onD ? "day" : "none";
          }
          return { rib10: rib10c, dayAtr, lvl };
        })(),
        trend: st.trendDay && st.trendDay.$SPX && st.trendDay.$SPX.active && f.track ? (st.trendDay.$SPX.dir === f.track.dir ? "with" : "against") : "none",
        // PDF 12: 0DTE volume spiking on the trade's side (calls for a call trade) = with; the other side spiking = against
        flow: (() => { const F = GX && GX.lb && GX.lb.flow; if (!F || !f.track || (sym !== "$SPX" && sym !== "SPY")) return null; const up = f.track.dir === "bull";
          const w = up ? F.callSpike && F.calls > F.puts : F.putSpike && F.puts > F.calls, ag = up ? F.putSpike && F.puts > F.calls : F.callSpike && F.calls > F.puts;
          return w ? "with" : ag ? "against" : "quiet"; })(),
      };
      // counter-context warning on the alert (the paper account takes it at 1 contract; the data collector as usual)
      for (const f of found) if (f.sym === sym && f.track && f.ctx && !f.agWarned) {
        const c = f.ctx, ag = [c.trend === "against" && "the trend", c.phase === "against" && "the 10m phase", c.phaseD === "against" && "the daily phase", c.vix === false && "VIX"].filter(Boolean);
        f.agWarned = true;
        if (ag.length) f.text += `
⚠️ **Against ${ag.join(" + ")}:** signals like this went green 14% of the time (11/13-16, avg option -36%). The paper account takes 1 contract.`;
      }
      // SPX focus: SPY only gauges SPX (its own setups would duplicate SPX's); your plan alerts on SPY prices still post
      if (sym === "SPY") for (const f of found) if (f.sym === sym && f.kind !== "plan") f.drop = "SPY duplicates SPX";
      // VIX must not fight the trade (VIX is the inverse of SPX), and every trade signal says why in plain words
      if (sym === "$SPX" || sym === "SPY") {
        const vs = vixState(), V = st.vix10;
        const TDs = st.trendDay && st.trendDay.$SPX && st.trendDay.$SPX.active ? st.trendDay.$SPX.dir : null;
        for (const f of found) {
          if (f.sym !== sym || !f.track || f.drop || f.why) continue;
          const dir = f.track.dir, bull = dir === "bull";
          // Saty (11/24): VIX moves opposite SPX ~80% of the time; when both move the SAME way on the last 10m bar, ignore VIX and trade SPX
          const T10s = st.tf10 && st.tf10[sym], spxMv = T10s && T10s.lastClose != null && T10s.prevClose != null ? Math.sign(T10s.lastClose - T10s.prevClose) : 0;
          const vixIgnored = !!(V && spxMv && Math.sign(V.last - V.prev) === spxMv);
          const against = !vixIgnored && ((bull && vs === "rising") || (!bull && vs === "falling"));
          // blocked only when VIX is clearly TRENDING against: its 10m cloud points the wrong way AND the last 10m bar kept going that way
          const rb = V && V.rib && V.rib.state;
          const strong = against && V && (bull ? rb === "bullish" && V.last >= V.prev : rb === "bearish" && V.last <= V.prev);
          if (strong && f.kind !== "plan") { f.drop = "VIX trending against"; continue; }
          if (strong) f.vixAgainst = true;
          const fam = famOf(f.key) || "";
          // never play against a trend day (except a confirmed Vomy, the reversal setup); your plan alerts still post
          if (TDs && TDs !== dir && fam !== "vomy" && fam !== "atr1") f.noTrade = "against trend mode";
          // replay with every rule: momentum breaks −0.36R (55) and 3m divergences −0.30R (8) still lose → watch only
          if ((fam === "mom" || fam === "div3m") && !f.noTradeWhy) f.noTradeWhy = "watch only: this setup lost money in the replay";
          if (f.noTradeWhy) f.noTrade = f.noTradeWhy;
          // core playbook (best after every rule; the paper "Core playbook only" challenger trades just these): ⭐ in the title
          if (CORE_FAMS.has(fam) && !f.noTrade && !/^⭐/.test(f.title)) f.title = "⭐ " + f.title;
          // opening window 9:33-10:00 (replay: 9:40-10:00 −0.22R): only ORB breaks and A+ cards are traded; the rest is watch-only
          const openWin = t.min < 600 && fam !== "orb" && fam !== "orb1m" && fam !== "ggo" && !(fam === "star" && f.grade === "A+");
          if (openWin) f.noTrade = "opening window";
          // end of day (PDF 16 check): after 3:30 only A/A+ cards held up in the replay (+0.13R vs −0.17R for the rest)
          const eodWin = t.min >= 930 && fam !== "star";
          if (eodWin) f.noTrade = "end-of-day window";
          const what = fam.startsWith("div") ? (bull ? "SPX made a lower low but momentum (Phase Oscillator) made a higher low: sellers are running out of steam" : "SPX made a higher high but momentum (Phase Oscillator) made a lower high: buyers are running out of steam")
            : fam.startsWith("cbox") ? `SPX broke ${bull ? "up" : "down"} out of a tight ${fam.slice(4)} compression range; tight ranges usually lead to a bigger move`
            : fam === "box" ? `the 10m chart broke ${bull ? "up" : "down"} out of its compression box; that often starts a bigger move`
            : fam === "flip" ? `the 10m Phase Oscillator turned ${bull ? "up out of oversold" : "down out of overbought"}: momentum is shifting ${bull ? "up" : "down"}`
            : fam === "squeeze" ? `a 10m squeeze just released with the cloud ${bull ? "bullish" : "bearish"}: price tends to expand that way`
            : fam === "mom" ? "SPX broke a key level with VWAP and the 3m cloud agreeing"
            : fam === "plan-trigger" ? `SPX crossed your posted ${bull ? "call" : "put"} trigger`
            : fam === "star" ? `a ${bull ? "bullish" : "bearish"} reversal candle formed at a key level and most checks agree`
            : fam === "pb8" ? `in a strong ${bull ? "up" : "down"}trend SPX tested the 3m 8 EMA (top of the ribbon) and held: ride the trend, don't chase it`
            : fam === "ckl10" ? "Saty's 10m day-trade checklist lined up (trigger broken, trend cloud agrees, range left) and the pullback held: the no-chase entry"
            : fam === "atr1" ? `SPX ran a full ATR ${bull ? "down" : "up"} and just closed back inside it: an exhausted move that usually snaps back toward the midrange`
            : fam === "ggo" ?`SPX crossed the Golden Gate (±38.2% ATR) before noon with the 3m ribbon stacked: most such mornings reach the Golden Fib`
            : fam === "ggpb" ? `after crossing the Golden Gate, SPX pulled back to the 3m ribbon and held the 48 EMA: the PDF 7 entry, aiming for the Golden Fib`
            : fam === "pb21" ?`SPX pulled back into the 3m 21 EMA in a ${bull ? "rising" : "falling"} ribbon and held: the wait-for-the-pullback entry (no chasing)`
            : fam === "tlbrk" ? `3m closed ${bull ? "above" : "below"} the pullback trendline in a ${bull ? "rising" : "falling"} ribbon after a dip to the 21 EMA: the break-of-the-pullback entry`
            : fam === "vomy" ? `the ${bull ? "falling" : "rising"} 3m ribbon broke and held the 48 EMA: a multi-EMA crossover reversal (${bull ? "inverse Vomy" : "Vomy"})`
            : "setup triggered";
          const ctxBits = [
            vs ? `VIX ${V ? V.last + " " : ""}${vs}${(bull && vs === "falling") || (!bull && vs === "rising") ? " ✓ confirms " + (bull ? "calls" : "puts") : vs === "mixed" ? " (not confirming yet)" : strong ? " ✗ trending against" : " ⚠ ticking against (no trend yet)"}` : null,
            rib10 ? `10m cloud ${rib10.state}${side(rib10) === dir ? " ✓" : side(rib10) ? " ✗" : ""}` : null,
            choppy ? "choppy market ⚠" : "trending market ✓",
            P ? (planSide === dir ? "with your plan ✓" : planSide ? "against your plan ✗" : "between your plan triggers") : null,
            // PDF 13 VIX pivot tested (36 days): SPX went the pivot's way only 37-44% of the time, so it's shown as info, not a ✓/✗
            V && st.vixPivot ? `VIX ${V.last > st.vixPivot ? "above" : "below"} its pivot ${st.vixPivot} (info)` : null,
            TDs ? (TDs === dir ? "with trend mode ✓" : "against trend mode ✗ (not paper traded)") : null,
            f.ctx && f.ctx.flow === "with" ? `0DTE ${bull ? "call" : "put"} volume spiking ✓` : f.ctx && f.ctx.flow === "against" ? `0DTE ${bull ? "put" : "call"} volume spiking ✗` : null,
            openWin ? "⏳ opening window (before 10:00): watch only, not paper traded" : null,
            f.noTradeWhy ? "⏳ " + f.noTradeWhy : null,
            // bigger picture: the first of your thesis levels / quarterly levels / D200 / W21 the trade runs into before its target
            (() => {
              if (sym !== "$SPX" || !f.track) return null;
              const e = f.track.entry ?? c0, tg = f.track.target, A = D.atr || 50;
              const big = [...(thesis && thesis.levels ? thesis.levels.map((x) => ["your " + x.name, x.price]) : []),
                ...(D.position ? [["quarterly pivot", D.position.prevClose], ["quarterly put trigger", D.position.atrLevels["-0.236"]], ["quarterly call trigger", D.position.atrLevels["+0.236"]], ["quarterly Golden Gate", D.position.atrLevels["-0.382"]]] : []),
                ["daily 200 EMA", D.ema200d], ["weekly 21 EMA", D.ema21w], ["daily 21 EMA", D.ema21d]].filter(([, v]) => v != null);
              const far = tg != null ? Math.abs(tg - e) : A * 0.4;
              const hit = big.filter(([, v]) => (bull ? v > e : v < e) && Math.abs(v - e) <= far && Math.abs(v - e) >= A * 0.02).sort((x, y) => Math.abs(x[1] - e) - Math.abs(y[1] - e))[0];
              return hit ? `⚠ runs into ${hit[0]} ${r2(hit[1])} first (bigger-picture level: take profit there or expect a fight)` : null;
            })(),
            eodWin ? "⏳ after 3:30 only A/A+ cards are paper traded (this one is watch only)" : null,
          ].filter(Boolean);
          f.why = true;
          f.text += `\n**Why:** ${what}.\n${ctxBits.join(" · ")}`;
        }
      }
      // take-profit ladder on every SPX trade signal (also used for the follow-up posts)
      if (sym === "$SPX") for (const f of found) {
        if (f.sym !== sym || !f.track || f.track.entry == null || f.track.stop == null || f.drop) continue;
        const lvAll = [...keyLevels, ["high of day", intra.hod], ["low of day", intra.lod]];
        const tps = tpLadder(f.track.dir, f.track.entry, f.track.stop, f.track.target, lvAll, D.atr);
        if (!tps) continue;
        f.tps = tps;
        f.text += `\n**Take profits:** ${tpText(tps)} · after TP1 move the stop to entry${f.track.needTrigger ? " (the bot posts when it triggers and at each level)" : " (the bot posts at each level)"}`;
      }
    } catch (e) {
      errors.push(`${show(sym)}: ${e.message}`);
    }
  }

  // dedupe, cooldowns, per-ticker hourly cap (whales, plan and A+ alerts are never capped)
  const sent = [];
  const candidates = [];
  // follow-ups on trades posted earlier (replies under the original signal)
  if (!dry) for (const m of mgmtMsgs) {
    const r = await post(env, { title: m.title, description: m.text, color: m.color, footer: { text: `${hhmm(t.min)} ET · trade follow-up` } }, m.replyTo).catch((e) => ({ ok: false, status: e.message }));
    if (!r.ok) errors.push("follow-up post: " + r.status);
  }
  for (const a of found) {
    if (a.drop) {
      st.dropKeys = st.dropKeys || {};
      if (!st.dropKeys[a.key]) {
        st.dropKeys[a.key] = a.drop; st.dropped = st.dropped || {}; st.dropped[a.drop] = (st.dropped[a.drop] || 0) + 1;
        // not posted, but the data collector still trades it once (so we learn whether the filter that dropped it helps)
        if (!dry && a.sym === "$SPX" && a.track && a.track.stop != null && a.contract && a.contract.symbol)
          candidates.push({ key: a.key, fam: famOf(a.key), kind: a.kind, grade: a.grade || null, score: a.score ?? null, ctx: a.ctx || null, title: a.title, et: hhmm(t.min), sym: a.sym,
            blocked: "dropped: " + a.drop, contract: a.contract, dir: a.track.dir, uEntry: a.track.entry, uStop: a.track.stop, uTarget: a.track.target, needTrigger: !!a.track.needTrigger, why: "" });
      }
      continue;
    }
    const last = st.fired[a.key];
    if (last && (a.once || now - last < (a.cooldown || 10) * 60000)) continue;
    const lastHour = st.alerts.filter((x) => x.sym === a.sym && (x.kind === "big" || x.kind === "momentum") && now - x.at < 3600e3).length;
    if (lastHour >= MAX_PER_TICKER_HOUR && (a.kind === "big" || a.kind === "momentum")) continue;
    st.fired[a.key] = now;
    const alert = { at: now, et: hhmm(t.min), kind: a.kind, sym: a.sym, title: a.title, text: a.text,
      ...(a.track ? { dir: a.track.dir, px: a.track.entry, stop: a.track.stop ?? null, target: a.track.target ?? null } : {}),   // dir / price / levels: the chart
      ...(a.contract && a.contract.symbol ? { contract: { symbol: a.contract.symbol, label: a.contract.label || a.contract.symbol, bid: a.contract.bid ?? null, ask: a.contract.ask ?? null }, fam: famOf(a.key) } : {}) };   // the journal's trade ticket
    st.alerts.push(alert);
    if (!dry && a.track && a.track.entry != null && a.track.stop != null && a.track.entry !== a.track.stop) {
      (st.track = st.track || []).push({ ...a.track, key: a.key, sym: a.sym, kind: a.kind, grade: a.grade || null, score: a.score ?? null, ctx: a.ctx || null, title: a.title, at: now, et: hhmm(t.min),
        contract: a.contract && a.contract.symbol ? { symbol: a.contract.symbol, label: a.contract.label } : null,
        // signals that enter right away are priced now; "entry on a 1m close" ones when they trigger
        optEntry: !a.track.needTrigger && a.contract && a.contract.ask > 0 ? a.contract.ask : null });
    }
    // every signal posted with a contract is a paper-trade candidate: that contract, that entry, that stop (in the signal's own ticker).
    // Watch-only / VIX-against / window-blocked ones go too, marked "blocked": only the data collector book takes those.
    if (!dry && a.track && a.track.stop != null && a.contract && a.contract.symbol) {
      candidates.push({ key: a.key, fam: famOf(a.key), kind: a.kind, grade: a.grade || null, score: a.score ?? null, ctx: a.ctx || null, title: a.title, et: hhmm(t.min), sym: a.sym,
        blocked: a.vixAgainst ? "VIX trending against the trade" : a.noTrade || null,
        contract: a.contract, dir: a.track.dir, uEntry: a.track.entry, uStop: a.track.stop, uTarget: a.track.target, needTrigger: !!a.track.needTrigger,
        why: (String(a.text).split("**Why:** ")[1] || "").trim() });
    }
    sent.push(alert);
    // user 11/18: only SPX signals post to Discord; the other tickers are still scored, learned from and paper traded (data collector)
    const spxOnly = a.sym === "$SPX" || /SPX/.test(a.title || "");
    // winners list (user 11/30: "add only winning trades / setups so we reduce noise"): a trade alert posts only if its setup is on
    // the list and nothing blocks it. Everything else stays in the journal and is still traded by the data collector, so it can
    // earn its way back. Your plan alerts and non-trade notices (open reading, trend day, Golden Gate) post as before.
    const keep = keepList(env), muted = keep.length > 0 && !!a.track && a.kind !== "plan" && (!keep.includes(famOf(a.key)) || !!a.noTrade || !!a.vixAgainst);
    if (!dry && (!spxOnly || muted)) alert.quiet = true;
    if (!dry && spxOnly && !muted) {
      // LB shakeout alerts (user 11/18): picture of the chart + SPX greek exposure + leaderboard (journal ?shot=1&mode=lb)
      const shiftWhy = shiftGate(a, famOf(a.key), st, paperModel, t, now);
      if (shiftWhy) a.pic = { ...(a.pic || {}), mv: a.pic && a.pic.mv ? a.pic.mv : a.track && a.track.target != null ? `Expected shift ${a.track.dir === "bull" ? "UP" : "DOWN"} → ${a.track.target}` : String(a.title || "").replace(/^\W+/, "").split("·")[0].trim() };
      const lbPic = /^lb(inc|shake):/.test(a.key) || shiftWhy ? await chartShot(env, { writeJSON }, { mode: "lb", dir: a.track ? a.track.dir : "", e: a.track ? a.track.entry : "", s: a.track ? a.track.stop : "", t: a.track ? a.track.target : "",
        label: a.title.replace(/^\W+/, "").split(":")[0], ...(a.pic || {}) }).catch((e) => { errors.push("lb picture: " + e.message); return null; }) : null;
      const r = await post(env, cardEmbed(a, `${hhmm(t.min)} ET · paper-test signal · react ✅ / ❌ to train the bot`), null, lbPic)
        .catch((e) => ({ ok: false, status: e.message }));
      // what the copy channel gets (wrangler COPY_FILTER): "lb" = leaderboard shakeout alerts only (incoming + watch),
      // "spx" = every SPX alert (SPX plan / VIX alerts included), "all" = everything
      const copyMode = env.COPY_FILTER || "lb";
      const copyOk = copyMode === "all" ? true : copyMode === "spx" ? a.sym === "$SPX" || /\bSPX\b/.test(a.title) : /^lb(inc|shake):/.test(a.key) || !!shiftWhy;
      const ce = cardEmbed(a, `${hhmm(t.min)} ET · SPX bot alert (copy)`);
      if (shiftWhy) ce.description = (`✅ **Passed the quality filter:** ${shiftWhy}\n\n` + (ce.description || "")).slice(0, 4000);
      const cp = !copyOk ? null : await postCopy(env, ce, lbPic);
      if (cp && !cp.ok) errors.push("copy channel post: " + cp.status + (cp.status === 403 ? " (bot can't post there: give it Send Messages + Embed Links)" : ""));
      if (!r.ok) errors.push("discord post: " + r.status);
      else if (!env.SIGNALS_WEBHOOK) { const j = await r.json().catch(() => null); if (j && j.id) { alert.mid = j.id; alert.key = a.key; } }
      if (r.ok && a.tps && !a.noTrade && a.track) (st.mgmt = st.mgmt || []).push({ key: a.key, sym: a.sym, title: a.title, dir: a.track.dir, entry: a.track.entry, stop: a.track.stop, tps: a.tps, at: now, mid: alert.mid || null, stage: a.track.needTrigger ? "wait" : "open", enteredAt: a.track.needTrigger ? null : now });
    }
  }
  // finished signals go to the bot scorecard (journal: Bot view)
  if (resolved.length) {
    const stats = (await readJSON(env, "bot:stats")) || { items: [] };
    for (const r of resolved) stats.items.push({ date: t.date, sym: r.sym, kind: r.kind, grade: r.grade, title: r.title, dir: r.dir, et: r.et, at: r.at,
      entry: r2(r.entry), stop: r2(r.stop), target: r2(r.target), outcome: r.outcome, R: r.R, mfeR: r.mfeR, maeR: r.maeR, key: r.key, fam: famOf(r.key), score: r.score ?? null, ctx: r.ctx || null,
      contract: r.contract ? r.contract.label : null, optEntry: r.optEntry ?? null, optExit: r.optExit ?? null,
      optPct: r.optEntry > 0 && r.optExit != null ? Math.round((r.optExit / r.optEntry - 1) * 100) : null });
    stats.items = stats.items.slice(-3000);
    await writeJSON(env, "bot:stats", stats);
  }
  st.errors = errors;
  st.updatedAt = now;
  if (!dry) await writeJSON(env, key, st);
  const planOf = (s) => plans[s] && plans[s].plan;
  // "Event: CPI 8:30" / "Event: FOMC 2:00pm" lines in today's plan posts (no am/pm: hours 1-7 are afternoon)
  const events = [];
  for (const p of posts) for (const m of String(p.raw || "").replace(/\*/g, "").matchAll(/\bevents?\s*[:\-]\s*([^\n]*?)\b(\d{1,2}):(\d{2})\s*(am|pm)?/gi)) {
    let h = +m[2];
    const ap = (m[4] || "").toLowerCase();
    if (ap === "pm" && h < 12) h += 12; else if (!ap && h < 8) h += 12;
    events.push({ name: m[1].replace(/\s*(?:at|@)?\s*$/i, "").trim() || "event", min: h * 60 + +m[3] });
  }
  const paper = { candidates, events, kl: st.kl || {},
    tf10: Object.fromEntries(Object.entries(st.tf10 || {}).map(([s, v]) => [s, v && v.rib ? v.rib.state : null])),
    tf1: st.tf1 || {}, tf3: st.tf3 || {}, flow: (GX && GX.lb && GX.lb.flow) || null,
    spx1m: (st.spx1m || []).slice(-90),   // SPX 1m bars [t,o,h,l,c]: 1m / 3m swing structure for the paper exits (11/18)
    plan: { call: (planOf("SPY") || {}).spxCall || (planOf("$SPX") || {}).spxCall || null, put: (planOf("SPY") || {}).spxPut || (planOf("$SPX") || {}).spxPut || null } };
  return { group, plans: Object.keys(plans), sent, errors, found: found.length, paper };
}

export async function testWebhook(env) {
  const r = await post(env, { title: "✅ Signals connected", description: "Large moves, momentum, your plans and A/A+ setups for SPY, SPX, TSLA, MU, META, AVGO, SPCX, MSTR, GOOGL, AAPL will post here during market hours (9:30-4:00 ET).", color: COLORS.bull });
  return { ok: r.ok, status: r.status, detail: r.ok ? undefined : (await r.json().catch(() => ({}))).message };
}
