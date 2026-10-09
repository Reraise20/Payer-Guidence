// ════════════════════════════════════════════════════════════════════════════
// PayerIQ Pro — SHARED STORAGE BLOCK (Supabase-backed, localStorage mirror)
//
// DROP-IN REPLACEMENT for the block in index.html that currently runs from
//   "// PAYER KNOWLEDGE BASE ENGINE  /  Persistent localStorage"
// down to and including  getDenialWinRate()  and the  var S = {...}  literal.
//
// Design: hydrate-once read-through cache.
//   • Reads are synchronous off an in-memory cache — buildKBContext() is called
//     inline inside callAI() and cannot await, so this must stay sync.
//   • localStorage is seeded first so the first paint is never empty, then
//     overwritten by Supabase once hydration lands.
//   • Writes go to Supabase and update cache + mirror. Last write wins; no
//     merge logic, which is fine for entries one person edits at a time.
//
// Also included at the bottom: replacements for addDenialLog(), attachPatterns()
// and init(), which are the only other functions that touch the stores.
// ════════════════════════════════════════════════════════════════════════════

var KB_KEY     = "payeriq_kb_v1";       // localStorage mirror, not source of truth
var DENIAL_KEY = "payeriq_denials_v1";

var KB_CACHE     = {};
var DENIAL_CACHE = [];
var STORE_ONLINE = false;   // false until a successful hydrate

// ─── localStorage mirror helpers ────────────────────────────────────────────
function readMirror(key, fallbackJson){
  try { return JSON.parse(localStorage.getItem(key) || fallbackJson); }
  catch(e){ try { return JSON.parse(fallbackJson); } catch(e2){ return null; } }
}
function writeMirror(key, val){
  try { localStorage.setItem(key, JSON.stringify(val)); }
  catch(e){ console.warn("Mirror write failed", key, e); }
}

// Seed from the mirror immediately so the UI renders with last-known data
KB_CACHE     = readMirror(KB_KEY, "{}")     || {};
DENIAL_CACHE = readMirror(DENIAL_KEY, "[]") || [];

// ─── KB: synchronous reads off the cache ────────────────────────────────────
function loadKB(){ return KB_CACHE || {}; }

function saveKB(kb){
  KB_CACHE = kb || {};
  writeMirror(KB_KEY, KB_CACHE);
}

function getKBEntry(payer){
  return (KB_CACHE && KB_CACHE[payer]) || null;
}

function kbPayerCount(){
  return Object.keys(KB_CACHE || {}).length;
}

// Write-through: update cache first (UI stays responsive), then persist.
function setKBEntry(payer, data){
  if(!payer) return Promise.resolve(false);
  var merged = Object.assign({}, KB_CACHE[payer] || {}, data || {}, {
    updated: new Date().toLocaleDateString(),
    updated_by: (typeof getVerifyUser === "function" ? getVerifyUser() : "") || "team"
  });
  KB_CACHE[payer] = merged;
  writeMirror(KB_KEY, KB_CACHE);

  return fetch("/api/kb", {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({
      payer:      payer,
      timely:     merged.timely     || "",
      portal:     merged.portal     || "",
      auth_cpts:  merged.auth_cpts  || "",
      patterns:   merged.patterns   || "",
      notes:      merged.notes      || "",
      updated_by: merged.updated_by
    })
  })
  .then(function(r){ return r.ok; })
  .catch(function(){ return false; })
  .then(function(ok){
    if(!ok) flagStoreOffline("KB entry saved locally only — could not reach the server.");
    return ok;
  });
}

function deleteKBEntry(payer){
  if(!payer) return Promise.resolve(false);
  delete KB_CACHE[payer];
  writeMirror(KB_KEY, KB_CACHE);

  return fetch("/api/kb?payer=" + encodeURIComponent(payer), { method: "DELETE" })
    .then(function(r){ return r.ok; })
    .catch(function(){ return false; })
    .then(function(ok){
      if(!ok) flagStoreOffline("Deleted locally only — could not reach the server.");
      return ok;
    });
}

// Unchanged contract — still returns the string prepended to AI prompts
function buildKBContext(payer){
  if(!payer) return "";
  var entry = getKBEntry(payer);
  if(!entry) return "";
  var parts = ["[INTERNAL KB — TEAM-VERIFIED DATA FOR "+payer.toUpperCase()+"]"];
  if(entry.timely)   parts.push("• Timely Filing Limit: "+entry.timely);
  if(entry.portal)   parts.push("• Payer Portal / Contact: "+entry.portal);
  if(entry.auth_cpts)parts.push("• Auth-Required CPTs: "+entry.auth_cpts);
  if(entry.patterns) parts.push("• Known Denial Patterns: "+entry.patterns);
  if(entry.notes)    parts.push("• Additional Notes: "+entry.notes);
  parts.push("Use this verified internal knowledge as the primary source. Supplement with live search only for information not covered above.");
  return parts.join("\n");
}

// ─── DENIAL LOG: synchronous reads off the cache ────────────────────────────
function loadDenialLog(){ return DENIAL_CACHE || []; }

function saveDenialLog(logArr){
  DENIAL_CACHE = logArr || [];
  writeMirror(DENIAL_KEY, DENIAL_CACHE);
}

// Append one denial. Replaces the old "push then save whole array" pattern —
// the table is append-only so each log is a single INSERT.
function appendDenial(entry){
  var row = {
    payer:     entry.payer,
    code:      entry.code,
    cpt:       entry.cpt || "",
    outcome:   entry.outcome || "",
    notes:     entry.notes || "",
    logged_by: (typeof getVerifyUser === "function" ? getVerifyUser() : "") || "team"
  };

  // Optimistic local insert so the list updates instantly
  var optimistic = Object.assign({}, row, {
    id: "tmp_" + Date.now(),
    by: row.logged_by,
    date: new Date().toLocaleDateString()
  });
  DENIAL_CACHE.unshift(optimistic);
  writeMirror(DENIAL_KEY, DENIAL_CACHE);

  return fetch("/api/denials", {
    method: "POST",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify(row)
  })
  .then(function(r){ return r.ok ? r.json() : null; })
  .catch(function(){ return null; })
  .then(function(data){
    if(data && data.denial){
      // Swap the optimistic row for the server row (real id, real timestamp)
      var i = DENIAL_CACHE.indexOf(optimistic);
      if(i >= 0) DENIAL_CACHE[i] = data.denial;
      writeMirror(DENIAL_KEY, DENIAL_CACHE);
      return true;
    }
    flagStoreOffline("Denial logged locally only — could not reach the server.");
    return false;
  });
}

// Record won/lost on an existing denial. This is what gives getDenialWinRate()
// and the fishbone recurrence block something real to report.
function setDenialOutcome(id, outcome){
  if(!id) return Promise.resolve(false);
  for(var i=0;i<DENIAL_CACHE.length;i++){
    if(DENIAL_CACHE[i].id === id){ DENIAL_CACHE[i].outcome = outcome; break; }
  }
  writeMirror(DENIAL_KEY, DENIAL_CACHE);

  return fetch("/api/denials", {
    method: "PATCH",
    headers: {"Content-Type":"application/json"},
    body: JSON.stringify({ id: id, outcome: outcome })
  })
  .then(function(r){ return r.ok; })
  .catch(function(){ return false; });
}

function clearDenialLog(){
  DENIAL_CACHE = [];
  writeMirror(DENIAL_KEY, DENIAL_CACHE);
  return fetch("/api/denials?all=1", { method: "DELETE" })
    .then(function(r){ return r.ok; })
    .catch(function(){ return false; });
}

// Unchanged contract — now computed over the shared team log
function getDenialWinRate(payer){
  var logArr = DENIAL_CACHE.filter(function(e){ return e.payer===payer && e.outcome; });
  if(!logArr.length) return null;
  var wins = logArr.filter(function(e){ return e.outcome==="won"; }).length;
  return Math.round((wins/logArr.length)*100);
}

// ─── RECURRENCE (the payload the fishbone has been missing) ─────────────────
// Server-aggregated: how often this payer/code pair has hit inside the window,
// and the appeal win rate where an outcome was recorded.
function getDenialRecurrence(payer, code, days){
  if(!payer) return Promise.resolve(null);
  var url = "/api/denials?summary=1&payer=" + encodeURIComponent(payer) +
            (code ? "&code=" + encodeURIComponent(code) : "") +
            "&days=" + (days || 90);
  return fetch(url)
    .then(function(r){ return r.ok ? r.json() : null; })
    .catch(function(){ return null; })
    .then(function(d){ return (d && d.summary && d.summary.length) ? d.summary : null; });
}

// Turn that summary into a prompt block. Drop into runFishbone() so the model
// is reasoning about THIS practice's history, not a cold single claim.
function buildRecurrenceContext(summary, windowDays){
  if(!summary || !summary.length) return "";
  var lines = ["[PRACTICE DENIAL HISTORY — last " + (windowDays||90) + " days, from this team's shared log]"];
  summary.forEach(function(s){
    var l = "• " + s.payer + " / " + s.code + ": " + s.hits + " occurrence" + (s.hits===1?"":"s");
    if(s.last_seen) l += ", most recent " + String(s.last_seen).slice(0,10);
    if(s.win_rate !== null && s.win_rate !== undefined){
      l += " — " + s.won + " of " + s.decided + " appeals won (" + s.win_rate + "%)";
    } else {
      l += " — no appeal outcomes recorded yet";
    }
    lines.push(l);
  });
  lines.push("Treat a repeating pair as evidence of a SYSTEMIC cause, not a one-off claim error. Weight the primary_root_cause and prevention_strategy toward whatever would stop the recurrence. If a prior appeal win rate is low, say so and steer toward front-end prevention over appealing again.");
  return lines.join("\n");
}

// ─── HYDRATION ──────────────────────────────────────────────────────────────
function flagStoreOffline(msg){
  STORE_ONLINE = false;
  var el = document.getElementById("storeStatus");
  if(el){
    el.innerHTML = '<span style="color:var(--amber);font-family:JetBrains Mono,monospace;font-size:8px;">⚠ OFFLINE — LOCAL COPY</span>';
    el.title = msg || "";
  }
  if(msg) console.warn(msg);
}

function hydrateStores(){
  return Promise.all([
    fetch("/api/kb").then(function(r){ return r.ok ? r.json() : null; }).catch(function(){ return null; }),
    fetch("/api/denials?limit=500").then(function(r){ return r.ok ? r.json() : null; }).catch(function(){ return null; })
  ])
  .then(function(res){
    var kbRes = res[0], dnRes = res[1];
    var ok = true;

    if(kbRes && kbRes.kb){ KB_CACHE = kbRes.kb; writeMirror(KB_KEY, KB_CACHE); }
    else ok = false;

    if(dnRes && Array.isArray(dnRes.denials)){
      DENIAL_CACHE = dnRes.denials;
      writeMirror(DENIAL_KEY, DENIAL_CACHE);
    } else ok = false;

    // S is built before hydration finishes — repoint it at the fresh array
    if(typeof S === "object" && S) S.denialLog = DENIAL_CACHE;

    STORE_ONLINE = ok;
    if(!ok) flagStoreOffline("Showing the last copy saved on this device.");
    return ok;
  });
}

// ─── STATE ──────────────────────────────────────────────────────────────────
var S = {
  mod: "payer",
  loading: false,
  lastContent: "",
  lastLetterPayer: "",
  enrollCardHtml: null,
  denialLog: loadDenialLog(),   // starts from the mirror, repointed after hydrate
  fbSelected: {}
};


// ════════════════════════════════════════════════════════════════════════════
// REPLACEMENTS for the three other functions that touch the stores.
// Find each one in index.html and swap it for the version below.
// ════════════════════════════════════════════════════════════════════════════

// ─── replaces addDenialLog() ────────────────────────────────────────────────
function addDenialLog(){
  var p=gv("m_lp"), c=gv("m_lc"), cpt=gv("m_lcpt");
  if(!p||!c){ alert("Please select a payer and denial code."); return; }
  appendDenial({ payer:p, code:c, cpt:cpt });
  S.denialLog = DENIAL_CACHE;
  renderForm();
  attachPatterns();
}

// ─── replaces attachPatterns() ──────────────────────────────────────────────
function attachPatterns(){
  var ab=document.getElementById("addLogBtn");
  if(ab) ab.onclick=addDenialLog;
  var cb=document.getElementById("clearLogBtn");
  if(cb) cb.onclick=function(){
    if(!confirm("Clear the denial log for the WHOLE TEAM? This cannot be undone.")) return;
    clearDenialLog().then(function(){
      S.denialLog = DENIAL_CACHE;
      renderForm(); attachPatterns(); renderEmpty();
    });
  };
}

// ─── replaces init() ────────────────────────────────────────────────────────
function init(){
  renderTopBC();
  renderSidebar();
  renderForm();
  renderEmpty();

  // Paint from the mirror first, then refresh from the shared store
  hydrateStores().then(function(){
    renderSidebar();                 // KB payer count in the footer
    if(S.mod === "patterns" || S.mod === "kb"){
      renderForm();
      if(S.mod === "patterns") attachPatterns();
      if(S.mod === "kb") attachKB();
    }
  });
}

init();
