// ════════════════════════════════════════════════════════════════════════
// PayerIQ Pro — Payer Network Verification: persistence hardening patch
//
// WHAT THIS FIXES
// The old savePayerVerification() ended in .catch(function(){ return null; })
// and markPayerStatus() ignored the result. A failed save therefore painted
// a green "✅ Contracted" badge exactly like a successful one — the team only
// found out on the next page load, when every payer was back to Unchecked.
// Same for fetchPayerVerifications(): a failed GET returned {} and the panel
// rendered a contracted payer as "🆕 Unchecked", which is worse than useless.
//
// HOW TO APPLY (index.html, inside the <script> block)
// Replace these four existing functions with the versions below, and add the
// new helpers at the top of the same section:
//     fetchPayerVerifications
//     savePayerVerification
//     window.markPayerStatus
//     renderPayerLaunchPanel
// No <style> changes needed — the new UI bits are inline-styled.
// No change needed in runEnroll(): renderPayerLaunchPanel now accepts both
// the old plain map and the new {byCode, ok, error} shape.
//
// PREREQUISITE: run supabase_payer_verifications.sql first, or every save
// will now (correctly, loudly) fail.
// ════════════════════════════════════════════════════════════════════════


// ─── Store status tracking (mirrors the KB / denial-log pattern) ────────────
var PV_ONLINE     = true;
var PV_LAST_ERROR = "";

function pvCaptureFailure(r){
  if(r && r.ok){ PV_LAST_ERROR = ""; return Promise.resolve(true); }
  if(!r){ PV_LAST_ERROR = "No response from the server."; return Promise.resolve(false); }
  return r.text().then(function(t){
    var detail = "";
    try { var j = JSON.parse(t); detail = j.error || j.message || t; }
    catch(e){ detail = String(t||"").replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim(); }
    PV_LAST_ERROR = detail ? detail.slice(0,300) : ("HTTP " + r.status);
    return false;
  }).catch(function(){
    PV_LAST_ERROR = "HTTP " + r.status;
    return false;
  });
}

function pvErrorText(){
  return PV_LAST_ERROR || "No further detail available.";
}

function pvFlagOffline(){
  PV_ONLINE = false;
  var el = document.getElementById("pvStatus");
  if(el){
    el.innerHTML =
      '<div style="background:rgba(255,184,0,0.08);border:1px solid rgba(255,184,0,0.3);border-radius:7px;' +
      'padding:7px 10px;margin-bottom:10px;font-size:11px;color:var(--amber);line-height:1.55;">' +
      '&#9888; <strong>Statuses are NOT being saved for your team.</strong><br>' +
      '<span style="font-family:JetBrains Mono,monospace;font-size:9.5px;color:var(--tx2);">' +
      esc(pvErrorText()) + '</span><br>' +
      '<a href="/api/payer-verify?selftest=1" target="_blank" rel="noopener" ' +
      'style="color:var(--amber);font-family:JetBrains Mono,monospace;font-size:9px;text-decoration:underline;">' +
      'TAP TO DIAGNOSE</a></div>';
  }
}

function pvClearWarning(){
  PV_ONLINE = true;
  var el = document.getElementById("pvStatus");
  if(el) el.innerHTML = "";
}


// ─── Normalizer: accept old map shape or new result shape ───────────────────
function pvNormalize(v){
  if(!v) return { byCode:{}, ok:false, error:"Verification history could not be loaded." };
  if(v.byCode) return v;
  return { byCode:v, ok:true, error:"" };
}


// ─── REPLACES fetchPayerVerifications ───────────────────────────────────────
// Now distinguishes "no verifications recorded yet" from "lookup failed".
function fetchPayerVerifications(npi){
  if(!npi) return Promise.resolve({ byCode:{}, ok:true, error:"" });
  return fetch("/api/payer-verify?npi=" + encodeURIComponent(npi))
    .then(function(r){
      if(r.ok) return r.json().then(function(d){
        PV_LAST_ERROR = "";
        var byCode = {};
        (d && d.verifications ? d.verifications : []).forEach(function(v){
          byCode[v.payer_code] = v;
        });
        return { byCode: byCode, ok: true, error: "" };
      });
      return pvCaptureFailure(r).then(function(){
        return { byCode:{}, ok:false, error: pvErrorText() };
      });
    })
    .catch(function(e){
      PV_LAST_ERROR = "Could not reach the server (" + ((e && e.message) || "network error") + ").";
      return { byCode:{}, ok:false, error: pvErrorText() };
    });
}


// ─── REPLACES savePayerVerification ─────────────────────────────────────────
// Resolves to {ok, verification}. Never silently swallows a failure.
// byOverride lets an automated source (Humana FHIR) attribute itself.
function savePayerVerification(npi, payerCode, status, byOverride){
  var user = byOverride || getVerifyUser() || "team";
  return fetch("/api/payer-verify", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({ npi: npi, payer_code: payerCode, status: status, verified_by: user })
  })
  .then(function(r){
    if(r.ok) return r.json().then(function(d){
      PV_LAST_ERROR = "";
      PV_ONLINE = true;
      return { ok:true, verification: (d && d.verification) || null };
    });
    return pvCaptureFailure(r).then(function(){ return { ok:false, verification:null }; });
  })
  .catch(function(e){
    PV_LAST_ERROR = "Could not reach the server (" + ((e && e.message) || "network error") + ").";
    return { ok:false, verification:null };
  });
}


// ─── REPLACES window.markPayerStatus ────────────────────────────────────────
// Optimistic update, then CONFIRM or REVERT. A badge that says "Contracted"
// now means a row exists in Supabase that says so.
window.markPayerStatus = function(npi, payerCode, statusValue){
  if(!statusValue) return;

  var row   = document.querySelector('.payer-row[data-payer="' + payerCode + '"]');
  var badge = row ? row.querySelector(".payer-status-badge") : null;

  if(!npi){
    alert("Cannot save this status — no NPI was resolved for this provider.\n\n" +
          "Run the enrollment check by 10-digit NPI number so the status can be stored for your team.");
    return;
  }

  // Snapshot so we can roll back on failure
  var prevStatus     = row   ? (row.getAttribute("data-status") || "unchecked") : "unchecked";
  var prevBadgeHtml  = badge ? badge.innerHTML : "";
  var prevBadgeClass = badge ? badge.className : "";

  // Optimistic — but clearly marked as in-flight
  if(row) row.setAttribute("data-status", statusValue);
  if(badge){
    badge.className = "payer-status-badge " + statusValue;
    badge.innerHTML = payerStatusLabel(statusValue) +
      ' <span class="payer-status-meta">saving&hellip;</span>';
  }

  savePayerVerification(npi, payerCode, statusValue).then(function(res){
    if(res.ok){
      var v = res.verification || {};
      if(badge){
        badge.innerHTML = payerStatusLabel(statusValue) + ' ' + payerStatusMeta({
          verified_by: v.verified_by || getVerifyUser() || "team",
          verified_at: v.verified_at || new Date().toISOString()
        });
      }
      pvClearWarning();
      return;
    }

    // Roll back — do NOT leave a green badge over an unsaved status
    if(row)   row.setAttribute("data-status", prevStatus);
    if(badge){ badge.className = prevBadgeClass; badge.innerHTML = prevBadgeHtml; }
    pvFlagOffline();
    alert("That status was NOT saved — your team will not see it.\n\n" + pvErrorText() +
          "\n\nFor a full diagnosis open:\n" + location.origin + "/api/payer-verify?selftest=1");
  });
};


// ─── Humana FHIR auto-result: persist it instead of losing it on reload ─────
// Only writes when nobody has manually set Humana for this NPI, so a human
// decision always wins.
function pvMaybePersistHumana(npi, humanaFhir, verifyResult){
  if(!npi || !humanaFhir || !humanaFhir.contracted) return;
  if(!verifyResult || !verifyResult.ok) return;        // don't write blind if the read failed
  if(verifyResult.byCode && verifyResult.byCode.humana) return;  // human already decided
  savePayerVerification(npi, "humana", "contracted", "humana-fhir");
}


// ─── REPLACES renderPayerLaunchPanel ────────────────────────────────────────
// Only change vs the original: accepts the {byCode, ok, error} shape, renders
// a #pvStatus slot for the offline banner, and warns when history failed to
// load so an unchecked badge is never mistaken for a verified answer.
function renderPayerLaunchPanel(providerData, verifications, humanaFhir){
  var vres   = pvNormalize(verifications);
  var byCode = vres.byCode || {};

  var npi = providerData.npi || "";
  pvMaybePersistHumana(npi, humanaFhir, vres);

  var groups = {"National Commercial":[], "Government":[], "MA / ACA / Niche":[]};
  PAYER_LAUNCHERS.forEach(function(p){ groups[p.category].push(p); });

  var html = '<div class="payer-launch-panel">' +
    '<div class="payer-launch-header">&#128269; PAYER NETWORK VERIFICATION &mdash; QUICK LAUNCH</div>' +
    '<div class="payer-launch-subtitle">Tap each payer to verify in their portal (pre-filled with provider info). Mark status to share with your team. Humana auto-verifies via its FHIR API.</div>' +
    '<div id="pvStatus"></div>' +
    '<div class="payer-user-bar">Verifying as: <span class="payer-user-name" id="payerUserName" onclick="editPayerUser()">' +
      esc(getVerifyUser() || "(tap to set name)") + '</span></div>';

  var renderRow = function(payer){
    var displayName = getPayerDisplayName(payer, providerData.state);
    var url = buildPayerLaunchUrl(payer, providerData);
    var v = byCode[payer.code] || null;
    var status = (v && v.status) ? v.status : "unchecked";

    var humanaBadge = "";
    if(payer.code === "humana"){
      if(humanaFhir && humanaFhir.contracted){
        humanaBadge = '<span class="payer-auto-badge success" title="Verified via Humana FHIR API">FHIR &#9989; ' +
          (humanaFhir.role_count||0) + ' role' + ((humanaFhir.role_count===1)?'':'s') + '</span>';
        if(status === "unchecked"){ status = "contracted"; }
      } else if(humanaFhir && humanaFhir.error){
        humanaBadge = '<span class="payer-auto-badge warn">FHIR &#9888;</span>';
      } else if(humanaFhir){
        humanaBadge = '<span class="payer-auto-badge fail">FHIR: no record</span>';
      } else {
        humanaBadge = '<span class="payer-auto-badge">FHIR &hellip;</span>';
      }
    }

    var statusLabel = (payer.code === "humana" && humanaFhir && humanaFhir.contracted && !v)
      ? '<span class="payer-status-meta">via Humana FHIR auto</span>'
      : payerStatusMeta(v);

    return '<div class="payer-row" data-payer="' + payer.code + '" data-status="' + status + '">' +
      '<span class="payer-initial" style="background:' + payer.color + '">' + esc(payer.initial) + '</span>' +
      '<div class="payer-name">' + esc(displayName) + (humanaBadge ? ' ' + humanaBadge : '') + '</div>' +
      '<span class="payer-status-badge ' + status + '">' + payerStatusLabel(status) + ' ' + statusLabel + '</span>' +
      '<a class="payer-verify-btn" href="' + esc(url) + '" target="_blank" rel="noopener" onclick="event.stopPropagation()">Verify &rarr;</a>' +
      '<select class="payer-mark-sel" onchange="markPayerStatus(\'' + esc(npi) + '\',\'' + payer.code + '\',this.value);this.value=\'\';">' +
        '<option value="">Mark&#9662;</option>' +
        '<option value="contracted">&#9989; Contracted</option>' +
        '<option value="not_contracted">&#10060; Not in Network</option>' +
        '<option value="pending">&#9201; Pending</option>' +
        '<option value="unchecked">&#128104; Reset</option>' +
      '</select>' +
    '</div>';
  };

  ["National Commercial", "Government", "MA / ACA / Niche"].forEach(function(cat){
    html += '<div class="payer-category-label">' + cat + '</div>';
    groups[cat].forEach(function(p){ html += renderRow(p); });
  });

  html += '</div>';

  // If the history read failed, say so AFTER the panel is in the DOM —
  // otherwise every row reads "Unchecked" and looks like fresh, true data.
  if(!vres.ok){
    setTimeout(function(){ pvFlagOffline(); }, 0);
  }

  return html;
}
