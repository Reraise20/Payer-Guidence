// ════════════════════════════════════════════════════════════════════════════
// PayerIQ Pro — FISHBONE + DENIAL PATTERNS PATCH
//
// Three changes, all client-side. Each block below REPLACES the function of the
// same name in index.html (or is NEW — marked as such).
//
//   1. runFishbone()       — injects shared denial history into the prompt
//   2. formPatterns()      — adds won/lost outcome capture + a launch button
//      attachPatterns()
//      markDenialOutcome() — NEW
//      fishboneFromPattern() — NEW
//
// Requires the Supabase storage block already in place: getDenialRecurrence(),
// buildRecurrenceContext() and setDenialOutcome() come from storage-patch.js.
// ════════════════════════════════════════════════════════════════════════════


// ─── REPLACES runFishbone() ─────────────────────────────────────────────────
// Was: built the prompt from the form alone — a cold read of one claim.
// Now: looks up how often this payer/code pair has hit across the team's shared
// log and what happened to past appeals, and hands that to the model before it
// reasons about root cause. A pair that recurs is systemic by definition; the
// model can only know that if you tell it.
function runFishbone(){
  var payer=sanitize(gv("fb_payer"),MAX_LENGTHS.short),code=gv("fb_code"),rarc=gv("fb_rarc"),cpt=sanitize(gv("fb_cpt"),MAX_LENGTHS.short);
  var dos=gv("fb_dos"),bal=gv("fb_bal"),prob=gv("fb_prob");
  var desc=sanitize(gv("fb_desc"),MAX_LENGTHS.long),tried=sanitize(gv("fb_tried"),MAX_LENGTHS.medium);

  if(!validate([
    {id:"fb_prob", value:prob||desc, check:function(v){return v.length>=3;}, msg:"Select a problem type or describe the issue"},
    {id:"fb_desc", value:desc,       check:function(v){return !v||v.length<=MAX_LENGTHS.long;}, msg:"Description too long (max 2000 chars)"},
    {id:"fb_bal",  value:bal,        check:validateAmount, msg:"Enter a valid dollar amount"}
  ])) return;

  if(S.loading) return;
  S.loading = true;
  var btn = document.getElementById("runBtn");
  if(btn) btn.disabled = true;
  showLoading();

  // Pull practice history first — never let a failed lookup block the analysis
  var RECURRENCE_WINDOW_DAYS = 90;
  var recurrencePromise = payer
    ? getDenialRecurrence(payer, code || null, RECURRENCE_WINDOW_DAYS)
    : Promise.resolve(null);

  recurrencePromise.then(function(summary){
    var recurrenceCtx = buildRecurrenceContext(summary, RECURRENCE_WINDOW_DAYS);

    var prompt =
      "You are a senior Revenue Cycle Management expert performing a structured Fishbone (Ishikawa) root-cause analysis.\n\n"+
      "IMPORTANT — USE LIVE SEARCH:\n"+
      "Before building the fishbone, search the web for current, payer-specific information relevant to this case:\n"+
      (payer ? "- Search: \""+payer+" CARC "+(code||"denial")+" policy\" and \""+payer+" CPT "+(cpt||"")+" bundling rules\"\n" : "")+
      (code ? "- Search: \"CARC "+code+" denial reason\" and \"how to appeal CARC "+code+"\"\n" : "")+
      (cpt  ? "- Search: \"NCCI edit CPT "+cpt+"\" and \""+cpt+" billing guidelines 2026\"\n" : "")+
      "Use what you find to make the factors, root causes, and corrective actions SPECIFIC and CURRENT — not generic.\n"+
      "For the 'Payer Policy' category, reflect the actual current policy you found (cite the source domain in the detail field).\n\n"+

      (recurrenceCtx ? recurrenceCtx+"\n\n" : "")+

      "Return STRICT JSON ONLY — no markdown fences, no prose before or after.\n\n"+
      "PROBLEM DETAILS:\n"+
      "- Payer: "+(payer||"Not specified")+"\n"+
      "- CARC Denial Code: "+(code||"Not specified")+"\n"+
      (rarc?"- RARC Remark Code: "+rarc+"\n":"")+
      "- CPT Code(s): "+(cpt||"Not specified")+"\n"+
      "- Date of Service: "+(dos||"Not specified")+"\n"+
      "- Balance: $"+(bal||"Not specified")+"\n"+
      "- Problem Type: "+(prob||"See description")+"\n"+
      "- Description: "+(desc||"Not provided")+"\n"+
      (tried?"- Already tried: "+tried+"\n":"")+
      "\nReturn this EXACT JSON shape:\n"+
      '{\n'+
      '  "problem": "<one sentence summary of the core billing problem, max 100 chars>",\n'+
      '  "categories": [\n'+
      '    {"name":"Coding & Billing","icon":"💻","color":"cyan","factors":[{"factor":"<≤45 chars>","detail":"<1-2 sentences>"}]},\n'+
      '    {"name":"Documentation","icon":"📋","color":"violet","factors":[...]},\n'+
      '    {"name":"Eligibility & Coverage","icon":"✅","color":"amber","factors":[...]},\n'+
      '    {"name":"Process & Workflow","icon":"⚙️","color":"green","factors":[...]},\n'+
      '    {"name":"Payer Policy","icon":"🏥","color":"red","factors":[...]},\n'+
      '    {"name":"People & Training","icon":"👥","color":"blue","factors":[...]}\n'+
      '  ],\n'+
      '  "primary_root_cause": {"category":"<one of the 6 names above>","explanation":"<2-3 sentences why this is the primary cause>"},\n'+
      '  "corrective_actions": [{"action":"<specific action>","owner":"<role e.g. Coder, AR Specialist, Manager>","timeline":"<e.g. Within 5 days>"}],\n'+
      '  "prevention_strategy": ["<systemic improvement>", "..."]\n'+
      '}\n\n'+
      "RULES — VIOLATIONS = INVALID OUTPUT:\n"+
      "1. All 6 categories MUST be present in the order shown.\n"+
      "2. factor.factor must be ≤45 chars (it goes on a diagram label).\n"+
      "3. Use category 'color' values EXACTLY: cyan, violet, amber, green, red, blue.\n"+
      "4. 2-4 factors per category. Be SPECIFIC to the payer, codes, and scenario using your live search results. No generic filler.\n"+
      "5. corrective_actions: 3-5 items. prevention_strategy: 3-5 items.\n"+
      "6. In factor.detail and corrective_actions.action, you MAY reference a source domain in parentheses e.g. (cms.gov) — keep it brief.\n"+
      "7. For the 'Payer Policy' category factors: reflect the CURRENT policy you found via search, not guesses.\n"+
      (recurrenceCtx
        ? "8. The practice denial history above is REAL data from this team's log. If the pair recurs, primary_root_cause must explain the RECURRENCE, not just this one claim, and prevention_strategy must target whatever lets it keep happening. If past appeals on this pair mostly lost, say so plainly and weight the plan toward front-end prevention rather than appealing again.\n"
        : "")+
      "9. Output PURE JSON. No code fences. No prose.";

    // PHI check before anything leaves the browser
    var phiHits = detectPHI(prompt);
    if(phiHits.length){
      if(!confirm("Possible PHI detected:\n\n"+phiHits.join(", ")+"\n\nPlease avoid entering patient-identifiable information.")){
        S.loading = false;
        if(btn) btn.disabled = false;
        renderEmpty();
        return null;
      }
    }
    prompt = redactPHI(prompt);

    S.lastFishbonePrompt = prompt;
    S.lastPrompt = prompt;

    var kbCtx = (typeof buildKBContext === "function") ? buildKBContext(payer||"") : "";
    var systemWithKB = kbCtx ? SP + "\n\n" + kbCtx : SP;
    S._lastKBPayer = kbCtx ? payer : "";

    return fetch("/api/chat", {
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body: JSON.stringify({ messages:[{role:"user", content: prompt}], system: systemWithKB, module: "fishbone" })
    })
    .then(function(r){ return r.json().then(function(d){ return {status:r.status, data:d}; }); })
    .then(function(res){
      var data = res.data;
      if(data.error && (data.retryable || data.canUseBackup)){
        setRetryResult(data.error, data.retryable, data.canUseBackup);
        return;
      }
      if(res.status >= 400) throw new Error(data.error || "Server error "+res.status);
      var parsed = parseFishboneJSON(data.text || "");
      if(!parsed){
        setResult('<p style="color:var(--red)">⚠ Could not parse fishbone JSON from AI response. <button class="sec-btn" style="display:inline;padding:4px 12px;margin-left:8px;" onclick="retryBackup()">Try Backup AI</button></p>');
        return;
      }
      S.lastFishboneData = parsed;
      renderFishbone(parsed, data);
    });
  })
  .catch(function(err){
    setResult('<p style="color:var(--red)">⚠ Fishbone error: '+esc(String(err.message||err))+'</p>');
  })
  .then(function(){
    S.loading = false;
    var b = document.getElementById("runBtn");
    if(b) b.disabled = false;
  });
}


// ─── REPLACES formPatterns() ────────────────────────────────────────────────
// Adds two things the old version lacked:
//   • a 🐟 button per pattern — a pair that has hit 3+ times is exactly when a
//     fishbone is worth running, and retyping payer/code/CPT was pure friction
//   • a won/lost selector on recent entries — nothing in the app recorded
//     outcomes, so getDenialWinRate() returned null for every payer and the
//     fishbone's appeal-history line was always empty
function formPatterns(){
  var counts={}, meta={};
  for(var i=0;i<S.denialLog.length;i++){
    var e=S.denialLog[i];
    var k=e.payer+" | "+e.code;
    counts[k]=(counts[k]||0)+1;
    if(!meta[k]) meta[k]={payer:e.payer, code:e.code, cpt:e.cpt||""};
  }
  var keys=Object.keys(counts);
  var sorted=[];
  for(var j=0;j<keys.length;j++) sorted.push([keys[j],counts[keys[j]]]);
  sorted.sort(function(a,b){return b[1]-a[1];});

  var logHTML="";
  if(S.denialLog.length>0){
    logHTML='<div style="border-top:1px solid rgba(0,229,255,0.07);padding-top:9px;">';
    logHTML+='<div class="flbl">PATTERN SUMMARY ('+S.denialLog.length+' entries)</div>';
    for(var k=0;k<sorted.length;k++){
      var key=sorted[k][0], cnt=sorted[k][1], m=meta[key];
      var col=cnt>=3?"var(--red)":cnt>=2?"var(--amber)":"var(--green)";
      var wr=getDenialWinRate(m.payer);
      var wrBadge=wr!==null?'<span style="font-size:9px;color:var(--green);font-family:JetBrains Mono,monospace;margin-left:6px;">'+wr+'% won</span>':"";
      var fbBtn='<button class="sec-btn" title="Run fishbone root-cause analysis on this pattern" '+
        'style="display:inline;padding:2px 7px;margin-left:6px;font-size:10px;line-height:1.4;" '+
        'onclick="fishboneFromPattern(\''+esc(m.payer).replace(/'/g,"\\'")+'\',\''+esc(m.code).replace(/'/g,"\\'")+'\',\''+esc(m.cpt).replace(/'/g,"\\'")+'\')">🐟</button>';
      logHTML+='<div class="log-row"><span style="color:var(--tx2)">'+esc(key)+'</span>'+
        '<span style="display:flex;align-items:center;gap:4px">'+
        '<span class="cnt-badge" style="background:'+col+'22;color:'+col+';border:1px solid '+col+'44">'+cnt+'x</span>'+
        wrBadge+fbBtn+'</span></div>';
    }
    logHTML+='</div>';

    // ── Recent entries with outcome capture ──────────────────────────────
    logHTML+='<div style="border-top:1px solid rgba(0,229,255,0.07);padding-top:9px;margin-top:9px;">';
    logHTML+='<div class="flbl">RECENT ENTRIES — SET OUTCOME</div>';
    logHTML+='<div style="font-size:10px;color:var(--tx3);line-height:1.5;margin-bottom:6px;">Recording won/lost is what makes the win-rate and the fishbone appeal history real.</div>';
    var recent = S.denialLog.slice(0,15);
    for(var r=0;r<recent.length;r++){
      var en=recent[r];
      var oc=en.outcome||"";
      var ocColor = oc==="won"?"var(--green)":oc==="lost"?"var(--red)":oc==="pending"?"var(--amber)":"var(--tx3)";
      var pending = String(en.id||"").indexOf("tmp_")===0;  // not yet confirmed by server
      logHTML+='<div class="log-row" style="align-items:center;">'+
        '<span style="color:var(--tx2);font-size:11px;flex:1;min-width:0;">'+
          esc(en.payer)+' · <span style="color:var(--cyan)">'+esc(en.code)+'</span>'+
          (en.cpt?' · '+esc(en.cpt):'')+
          '<span style="color:var(--tx3);font-size:9px;font-family:JetBrains Mono,monospace;"> '+esc(en.date||"")+(en.by?' · '+esc(en.by):'')+'</span>'+
        '</span>'+
        '<select class="payer-mark-sel" style="color:'+ocColor+';" '+(pending?'disabled title="Saving..."':'')+
          ' onchange="markDenialOutcome(\''+esc(en.id||"")+'\',this.value)">'+
          '<option value=""'+(oc===""?' selected':'')+'>— open —</option>'+
          '<option value="pending"'+(oc==="pending"?' selected':'')+'>⏳ Appealing</option>'+
          '<option value="won"'+(oc==="won"?' selected':'')+'>✅ Won</option>'+
          '<option value="lost"'+(oc==="lost"?' selected':'')+'>❌ Lost</option>'+
        '</select>'+
      '</div>';
    }
    if(S.denialLog.length>15){
      logHTML+='<div style="font-size:9px;color:var(--tx3);text-align:center;padding-top:5px;font-family:JetBrains Mono,monospace;">showing 15 of '+S.denialLog.length+'</div>';
    }
    logHTML+='</div>';

    logHTML+=runBtn("&#128269; Analyze Patterns with AI","runPatterns");
    logHTML+='<button id="clearLogBtn" class="sec-btn">&#10005; Clear All Entries</button>';
  }

  return '<div class="flbl">Log a Denial</div>'+
    fld("Payer",payerTypeahead('m_lp',''))+
    fld("Denial Code",codeInput("m_lc"))+
    fld("CPT Code (Optional)",'<input id="m_lcpt" class="nx-inp" placeholder="e.g. 45378">')+
    '<button id="addLogBtn" class="sec-btn" style="margin-top:0">+ Log This Denial</button>'+
    (S.denialLog.length===0?'<div style="color:var(--tx3);font-size:11px;text-align:center;padding:14px 0;">No denials logged yet.<br>Start logging to track patterns.</div>':logHTML);
}


// ─── REPLACES attachPatterns() ──────────────────────────────────────────────
// (supersedes the version shipped in storage-patch.js)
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


// ─── NEW: markDenialOutcome() ───────────────────────────────────────────────
// Persists won/lost/pending to the shared log, then repaints so the win-rate
// badge updates immediately.
function markDenialOutcome(id, outcome){
  if(!id) return;
  setDenialOutcome(id, outcome).then(function(ok){
    S.denialLog = DENIAL_CACHE;
    renderForm();
    attachPatterns();
    if(!ok && typeof flagStoreOffline === "function"){
      flagStoreOffline("Outcome saved locally only — could not reach the server.");
    }
  });
}


// ─── NEW: fishboneFromPattern() ─────────────────────────────────────────────
// Jumps straight into the Fishbone module with the pattern pre-filled.
// Bypasses switchMod() because that guards on S.mod and would no-op mid-flow.
function fishboneFromPattern(payer, code, cpt){
  if(S.loading) return;
  S.mod = "fishbone";
  S.lastContent = "";
  S.enrollCardHtml = null;
  renderTopBC(); renderSidebar(); renderForm(); renderEmpty();

  var p  = document.getElementById("fb_payer"); if(p)  p.value  = payer || "";
  var c  = document.getElementById("fb_code");  if(c)  c.value  = code  || "";
  var ct = document.getElementById("fb_cpt");   if(ct) ct.value = cpt   || "";

  var pr = document.getElementById("fb_prob");
  if(pr) pr.value = "Recurring denial pattern — same payer/code";

  var d = document.getElementById("fb_desc");
  if(d && !d.value){
    var n = S.denialLog.filter(function(e){ return e.payer===payer && e.code===code; }).length;
    d.value = "Recurring denial: " + payer + " has denied " + code +
      (cpt ? " on CPT " + cpt : "") + " " + n + " time" + (n===1?"":"s") +
      " in our log. Describe what the team has observed — then run the analysis.";
    d.focus();
    d.setSelectionRange(d.value.length, d.value.length);
  }
}
