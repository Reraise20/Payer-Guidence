// api/plannet.js — Multi-payer public provider-directory lookup (Da Vinci PDex Plan-Net)
//
// GET /api/plannet?npi=1234567890&first=Jane&last=Doe          → every enabled payer
// GET /api/plannet?npi=...&payer=humana,anthem&first=&last=    → just those payers
// GET /api/plannet?list=1                                      → which payers are enabled (no secrets)
//
// Response: { results: { <payer>: {
//     payer, label, launcher, states, listed, role_count, inactive_count,
//     practitioner_found, networks:[{ref,display}], warnings:[], error? } },
//   verified_at }
//
// "listed" = the payer's public directory shows an ACTIVE PractitionerRole for
// this NPI. Directories only have to cover Medicare Advantage, Medicaid and
// CHIP, so a "not listed" result says nothing about the payer's commercial
// plans — and a "listed" result is a signal, not proof of a contract for a
// specific TIN or plan.
//
// ── TURNING A PAYER ON ──────────────────────────────────────────────────────
// Humana is on by default. Every other payer stays OFF until you set its base
// URL in Vercel → Settings → Environment Variables, after registering for
// access with that payer:
//     PLANNET_<CODE>_BASE     e.g. PLANNET_ANTHEM_BASE = https://.../fhir/...
//     PLANNET_<CODE>_HEADERS  optional JSON of extra headers the payer issued,
//                             e.g. {"x-api-key":"abc123"}  or  {"apikey":"abc123"}
// <CODE> is the key below in capitals (UHC, ANTHEM, BCBSTX, ...).
// Payers that require OAuth (client credentials) are not supported yet.

const NPI_SYSTEM  = "http://hl7.org/fhir/sid/us-npi";
const NETWORK_EXT = "http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/network-reference";
const CALL_TIMEOUT_MS  = 7000;  // one HTTP call
const PAYER_BUDGET_MS  = 8500;  // all calls for one payer; payers run in parallel
const MAX_PAGES  = 2;
const MAX_PRACTS = 3;

// search: "identifier" = Practitioner?identifier=NPI works
//         "name"       = server has no identifier search; search by name, then match NPI
//         "auto"       = try identifier, fall back to name
// launcher: which row in the app's payer panel this feeds
// states:   only show it for providers practicing in these states (null = any)
const PAYERS = {
  humana:     { label: "Humana",                   launcher: "humana",   states: null,
                base: "https://fhir.humana.com/api", search: "identifier" },
  // Base URL published in Anthem's provider directory API documentation; the
  // "mcd" path appears to be the Medicaid product. Registration required.
  //   https://cmsmanapi.anthem.com/fhir/cms_mandate/mcd/
  anthem:     { label: "Anthem / Elevance",        launcher: "anthem",   states: null, search: "name" },
  // A third-party catalog lists https://api.uhc.com/fhir/R4 — confirm with UHC before using.
  uhc:        { label: "UnitedHealthcare",         launcher: "uhc",      states: null, search: "auto" },
  aetna:      { label: "Aetna",                    launcher: "aetna",    states: null, search: "auto" },
  cigna:      { label: "Cigna",                    launcher: "cigna",    states: null, search: "auto" },
  bcbstx:     { label: "BCBS of Texas",            launcher: "bcbs",     states: ["TX"], search: "auto" },
  bcbstn:     { label: "BCBS of Tennessee",        launcher: "bcbs",     states: ["TN"], search: "auto" },
  bcbsms:     { label: "BCBS of Mississippi",      launcher: "bcbs",     states: ["MS"], search: "auto" },
  carefirst:  { label: "CareFirst",                launcher: "bcbs",     states: ["MD","DC","VA"], search: "auto" },
  superior:   { label: "Superior HealthPlan",      launcher: "medicaid", states: ["TX"], search: "auto" },
  ambetter:   { label: "Ambetter",                 launcher: "centene",  states: null, search: "auto" },
  txmedicaid: { label: "Texas Medicaid (FFS)",     launcher: "medicaid", states: ["TX"], search: "auto" },
  gamedicaid: { label: "Georgia Medicaid (FFS)",   launcher: "medicaid", states: ["GA"], search: "auto" }
};

function payerConfig(key) {
  const p = PAYERS[key];
  if (!p) return null;
  const env = "PLANNET_" + key.toUpperCase();
  const base = (process.env[env + "_BASE"] || p.base || "").replace(/\/+$/, "");
  let headers = {};
  if (process.env[env + "_HEADERS"]) {
    try { headers = JSON.parse(process.env[env + "_HEADERS"]); }
    catch (e) { return Object.assign({ key }, p, { base, enabled: false, configError: env + "_HEADERS is not valid JSON" }); }
  }
  return Object.assign({ key }, p, { base, headers, enabled: !!base });
}

async function fhirGet(cfg, url, deadline) {
  const left = Math.min(CALL_TIMEOUT_MS, deadline - Date.now());
  if (left <= 0) throw Object.assign(new Error("Time budget used up"), { name: "AbortError" });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), left);
  try {
    const r = await fetch(url, {
      headers: Object.assign({ "Accept": "application/fhir+json", "User-Agent": "PayerIQ-Pro-Enrollment-Check/1.2" }, cfg.headers || {}),
      signal: ctl.signal
    });
    if (!r.ok) {
      const e = new Error(cfg.label + " directory returned " + r.status);
      e.status = r.status;
      throw e;
    }
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

// Collect one resource type across pages; only follow "next" on the same host.
async function searchAll(cfg, url, type, deadline) {
  const out = [];
  const host = new URL(cfg.base).host;
  let next = url;
  for (let page = 0; next && page < MAX_PAGES; page++) {
    const bundle = await fhirGet(cfg, next, deadline);
    for (const e of (bundle && Array.isArray(bundle.entry) ? bundle.entry : [])) {
      if (e && e.resource && e.resource.resourceType === type) out.push(e.resource);
    }
    const link = (bundle && Array.isArray(bundle.link) ? bundle.link : []).find(l => l.relation === "next");
    next = null;
    if (link && link.url) { try { if (new URL(link.url).host === host) next = link.url; } catch (e) {} }
  }
  return out;
}

const hasNpi = (r, npi) => (Array.isArray(r.identifier) ? r.identifier : []).some(i => i && String(i.value || "").trim() === npi);

function isActiveRole(role, now) {
  if (role.active === false) return false;
  const end = role.period && role.period.end ? Date.parse(role.period.end) : NaN;
  if (!isNaN(end) && end < now) return false;
  const start = role.period && role.period.start ? Date.parse(role.period.start) : NaN;
  if (!isNaN(start) && start > now) return false;
  return true;
}

async function findPractitioners(cfg, npi, first, last, deadline, warnings) {
  const found = [];
  const tryIdentifier = cfg.search === "identifier" || cfg.search === "auto";
  const tryName = cfg.search === "name" || cfg.search === "auto";

  if (tryIdentifier) {
    for (const q of [NPI_SYSTEM + "|" + npi, npi]) {
      try {
        const res = await searchAll(cfg, cfg.base + "/Practitioner?identifier=" + encodeURIComponent(q) + "&_count=10", "Practitioner", deadline);
        const ok = res.filter(p => p.id && hasNpi(p, npi));
        if (res.length && !ok.length) warnings.push("Identifier search returned other practitioners — ignored them.");
        if (ok.length) return ok.slice(0, MAX_PRACTS);
      } catch (e) {
        // 400 usually means the identifier parameter isn't supported — fall through to name search
        if (!(e.status === 400 && tryName)) throw e;
        break;
      }
    }
  }

  if (tryName) {
    if (!last) { warnings.push("This directory needs a name search, but no provider last name was available."); return found; }
    let url = cfg.base + "/Practitioner?family=" + encodeURIComponent(last) + "&_count=50";
    if (first) url += "&given=" + encodeURIComponent(first);
    const res = await searchAll(cfg, url, "Practitioner", deadline);
    return res.filter(p => p.id && hasNpi(p, npi)).slice(0, MAX_PRACTS);
  }
  return found;
}

async function lookupPayer(cfg, npi, first, last) {
  const out = { payer: cfg.key, label: cfg.label, launcher: cfg.launcher, states: cfg.states,
                listed: false, role_count: 0, inactive_count: 0, practitioner_found: false,
                networks: [], warnings: [] };
  if (cfg.configError) return Object.assign(out, { error: cfg.configError });
  const deadline = Date.now() + PAYER_BUDGET_MS;

  try {
    const practs = await findPractitioners(cfg, npi, first, last, deadline, out.warnings);
    if (!practs.length) return out;
    out.practitioner_found = true;

    const now = Date.now();
    const seen = new Set(), nets = new Set();
    let foreign = 0;
    for (const p of practs) {
      const ref = "Practitioner/" + p.id;
      const roles = await searchAll(cfg, cfg.base + "/PractitionerRole?practitioner=" + encodeURIComponent(ref) + "&_count=50", "PractitionerRole", deadline);
      for (const role of roles) {
        const pr = String((role.practitioner && role.practitioner.reference) || "");
        if (!(pr === ref || pr.endsWith("/" + ref))) { foreign++; continue; }
        if (role.id) { if (seen.has(role.id)) continue; seen.add(role.id); }
        if (!isActiveRole(role, now)) { out.inactive_count++; continue; }
        out.role_count++;
        for (const ext of (Array.isArray(role.extension) ? role.extension : [])) {
          if (ext && ext.url === NETWORK_EXT && ext.valueReference) {
            const d = ext.valueReference.display || ext.valueReference.reference || "";
            if (d && !nets.has(d)) { nets.add(d); out.networks.push({ ref: ext.valueReference.reference || "", display: d }); }
          }
        }
      }
    }
    if (foreign) out.warnings.push(foreign + " returned role(s) belonged to a different practitioner — ignored.");
    out.listed = out.role_count > 0;
    out.networks = out.networks.slice(0, 10);
    return out;
  } catch (err) {
    out.error = (err && err.name === "AbortError") ? cfg.label + " directory timed out" : ((err && err.message) || "Lookup failed");
    return out;
  }
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }

  if (req.query.list) {
    const payers = Object.keys(PAYERS).map(k => {
      const c = payerConfig(k);
      return { payer: k, label: c.label, launcher: c.launcher, states: c.states, enabled: c.enabled,
               search: c.search, configError: c.configError || undefined };
    });
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ payers });
  }

  const npi = String(req.query.npi || "").trim();
  if (!/^\d{10}$/.test(npi)) return res.status(400).json({ error: "Valid 10-digit NPI required", results: {} });
  const first = String(req.query.first || "").trim().slice(0, 40);
  const last  = String(req.query.last  || "").trim().slice(0, 60);

  const wanted = String(req.query.payer || "all").toLowerCase();
  const keys = wanted === "all" ? Object.keys(PAYERS) : wanted.split(",").map(s => s.trim()).filter(k => PAYERS[k]);
  const configs = keys.map(payerConfig).filter(c => c && (c.enabled || c.configError));

  const list = await Promise.all(configs.map(c => lookupPayer(c, npi, first, last)));
  const results = {};
  list.forEach(r => { results[r.payer] = r; });

  // Cache only when every payer answered cleanly; never cache an outage.
  const anyError = list.some(r => r.error);
  res.setHeader("Cache-Control", anyError ? "no-store" : "public, s-maxage=43200, stale-while-revalidate=86400");
  return res.status(200).json({ results, verified_at: new Date().toISOString() });
}
