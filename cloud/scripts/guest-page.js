// Builds public/guest.html: the page GUEST logins get. Only the Flow and GG tabs, cut out of ../index.html at deploy
// time so they stay identical to the owner's. Nothing about trades, the bot's signals, plans or drawn lines is included.
const fs = require("fs"), path = require("path");

module.exports = function buildGuest(html, outDir) {
  const s = html.replace(/\r\n/g, "\n");
  const cut = (from, to) => {
    const a = s.indexOf(from), b = s.indexOf(to, a + from.length);
    if (a < 0 || b < 0) throw new Error("guest page: can't find '" + from.trim().slice(0, 60) + "' ... '" + to.trim().slice(0, 40) + "' in index.html");
    return s.slice(a, b);
  };
  const line = (start) => cut(start, "\n") + "\n";
  const head = cut("<head>", "</head>").replace("<head>", "").replace(/<title>[\s\S]*?<\/title>/, "<title>SPX Flow</title>");
  const gg = cut('<section class="card" id="ggCard"', '<section class="card flow"');
  const flow = (cut('<section class="card flow" id="flowCard"', "</section>") + "</section>").replace(/<details class="fl-tos">[\s\S]*?<\/details>/, "");
  const code = [
    line("  const esc="), line("  const f2="), line("  const big="),
    cut("  // ---- Flow tab: money map", "  // command strip (every tab)"),
    cut("  function renderFlow(){", "  // ---- thinkorswim study"),
    cut("  const GXC={", "  // ---- SPX greek exposure ladder"),
    cut("  function renderLB(", "  document.querySelectorAll('input[name=\"gxTab\"]')"),
    cut("  // Golden-Gate tab:", "  function setView("),
  ].join("");
  const page = `<!doctype html>
<html lang="en">
<head>
<meta name="robots" content="noindex,nofollow">${head}</head>
<body class="view-flow">
  <div style="display:flex;justify-content:flex-end;padding:4px 10px"><a href="/logout" style="font:600 13px system-ui,sans-serif;color:inherit;opacity:.75">Sign out</a></div>
  <div class="viewsw" id="viewSw">
    <div class="seg" role="radiogroup" aria-label="Page">
      <label><input type="radio" name="view" value="flow" checked><span>Flow</span></label>
      <label><input type="radio" name="view" value="gg"><span>GG</span></label>
    </div>
  </div>
  <p class="hint" id="gStatus" role="status">Loading…</p>
  ${gg}${flow}
  <p class="hint">For information only. Not financial advice. Please don't share your login.</p>
<script>
(()=>{
  const $=q=>document.querySelector(q);
  let botRes=null; const chartOut=[], chTf="", isSPX=()=>true;
${code}
  // 0DTE board, like the owner's default
  const zeroDte=g=>{ const z=g&&g.zero; return z&&z.strikes&&z.strikes.length?{...g,totals:z.totals,flip:z.flip,callWall:z.callWall,putWall:z.putWall,strikes:z.strikes,eye:z.eye}:g; };
  async function load(){
    const st=$("#gStatus");
    try{ const r=await fetch("/api/guest",{cache:"no-store"}); const j=await r.json(); if(!j.ok) throw 0;
      botRes={greeks:zeroDte(j.greeks),greeksSpy:j.greeksSpy,state:j.state||{},signals:[]};
      const g=j.greeks; st.textContent=g&&g.date?"Data as of "+g.date+" "+(g.et||"")+" ET · refreshes every minute in market hours":"No data yet.";
      renderFlow();
    }catch(e){ st.textContent="Couldn't load the data. It will try again in a minute."; }
  }
  document.querySelectorAll('input[name="view"]').forEach(r=>r.addEventListener("change",()=>{
    document.body.classList.toggle("view-flow",r.value==="flow"); document.body.classList.toggle("view-gg",r.value==="gg");
    if(r.value==="gg") renderGG(); else renderFlow(); }));
  const grid=$(".fl-grid"); let off=false;
  const sync=()=>{ grid.classList.toggle("no-lb",off); const t=$("#flLbTog"); if(t) t.textContent=off?"🏆 Show leaderboard":"🏆 Hide leaderboard"; };
  [$("#flLbTog"),$("#flLbX")].forEach(e=>{ if(e) e.addEventListener("click",()=>{ off=!off; sync(); }); }); sync();
  load(); setInterval(()=>{ if(document.visibilityState==="visible") load(); },60000);
})();
</script>
</body>
</html>
`;
  fs.writeFileSync(path.join(outDir, "guest.html"), page);
};
