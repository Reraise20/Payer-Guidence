// api/claim-check.js
// Pre-bill claim check. Every result is read from CMS data saved in Supabase. No AI is called here.
//
//   POST /api/claim-check
//   { type: "medicare"|"ma"|"commercial"|"medicaid", payer, state: "texas", month: "2027-01",
//     lines: [{ cpt, mod, dx }] }            dx may hold several codes, separated by commas
//   → { verdict, ran, notChecked[], checks: [{ status, name, found, action, source }] }
//
// status: "fix" | "look" | "ok" | "unknown" (should have run but could not) | "skip" (no saved rules)
// A check without saved rules is reported as not checked. It is never guessed.
//
// Tables, all kept current by the sync jobs in the Denial-Analyser repo:
//   ncci_meta, ncci_edits        CMS bundling edits (quarterly)
//   pfs_releases, pfs_codes      CMS physician fee schedule codes
//   coverage_*, coverage_lookup  Medicare local coverage policies (weekly)

const NCCI_PAGE = "https://www.cms.gov/medicare/coding-billing/national-correct-coding-initiative-ncci-edits/medicare-ncci-procedure-procedure-ptp-edits";
const PFS_PAGE  = "https://www.cms.gov/medicare/payment/fee-schedules/physician/pfs-relative-value-files";

// Commercial payers whose own published policy says claims must follow the NCCI edits.
const NCCI_PAYERS = [
  { re: /\bbcbs ?tx\b|\b(bcbs|blue cross.*) (of )?texas\b/i, name: "BCBS of Texas",
    url: "https://www.bcbstx.com/docs/provider/tx/standards/clinical-pay-coding/2026/cpcp034-1-19-2026.pdf" }
];

const CPT_RE = /^([A-Z]\d{4}|\d{4}[A-Z]|\d{5})$/;
const DX_RE  = /^[A-Z]\d[0-9A-Z](\.[0-9A-Z]{1,4})?$/;
const TYPES  = ["medicare", "ma", "commercial", "medicaid"];

const isVisit = c => /^(99(20[2-5]|21[1-5]|2[2-9]\d|[34]\d\d)|92002|92004|92012|92014)$/.test(c);
// Modifiers CMS accepts for getting past an edit whose indicator is 1.
const VISIT_MODS = new Set("24 25 27 57".split(" "));
const PROC_MODS  = new Set("E1 E2 E3 E4 FA F1 F2 F3 F4 F5 F6 F7 F8 F9 TA T1 T2 T3 T4 T5 T6 T7 T8 T9 LT RT LC LD RC LM RI 58 59 78 79 91 XE XS XP XU".split(" "));

// Part B contractor for each state. CMS now also lists policies for the NGS states under "Wellpoint Federal".
const STATE_MACS = [
  ["Noridian", /noridian/i, ["california","hawaii","nevada","alaska","arizona","idaho","montana","north dakota","oregon","south dakota","utah","washington","wyoming"]],
  ["WPS", /\bwps\b|wisconsin physicians/i, ["iowa","kansas","missouri","nebraska","indiana","michigan"]],
  ["NGS", /national government services|\bngs\b|wellpoint federal/i, ["illinois","minnesota","wisconsin","connecticut","maine","massachusetts","new hampshire","new york","rhode island","vermont"]],
  ["Novitas", /novitas/i, ["arkansas","colorado","louisiana","mississippi","new mexico","oklahoma","texas","delaware","district of columbia","maryland","new jersey","pennsylvania","virginia"]],
  ["Palmetto GBA", /palmetto/i, ["alabama","georgia","tennessee","north carolina","south carolina","virginia","west virginia"]],
  ["First Coast", /first coast/i, ["florida","puerto rico"]],
  ["CGS", /\bcgs\b/i, ["kentucky","ohio"]]
];

const list = a => a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " and " + a[a.length - 1];
const uniq = a => [...new Set(a)];
const split = v => String(v === undefined || v === null ? "" : v).toUpperCase().split(/[\s,;]+/).filter(Boolean);

async function db(path, body) {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase is not configured");
  const r = await fetch(url.replace(/\/+$/, "") + "/rest/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", apikey: key, Authorization: "Bearer " + key },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(9000)
  });
  if (!r.ok) throw new Error("Supabase " + path.split("?")[0] + ": " + r.status);
  return r.json();
}

function readClaim(b) {
  const c = { type: String(b.type || ""), payer: String(b.payer || "").trim().slice(0, 120), state: String(b.state || "").trim().toLowerCase(), month: String(b.month || "") };
  if (!TYPES.includes(c.type)) return { error: "Choose a payer type." };
  if (c.type !== "medicare" && !c.payer) return { error: "Choose a payer." };
  if (c.type === "medicare" && !STATE_MACS.some(m => m[2].includes(c.state))) return { error: "Choose the state. Medicare coverage policies depend on it." };
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(c.month)) return { error: "Choose the month of service." };
  const raw = Array.isArray(b.lines) ? b.lines : [];
  if (!raw.length) return { error: "Add at least one procedure." };
  if (raw.length > 20) return { error: "Check up to 20 procedures at a time." };
  c.lines = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i] || {}, at = "Line " + (i + 1) + ": ";
    const l = { cpt: split(r.cpt).join(""), mods: split(r.mod), dx: uniq(split(r.dx)) };
    if (!CPT_RE.test(l.cpt)) return { error: at + "enter a valid CPT or HCPCS code." };
    if (l.mods.length > 4 || l.mods.some(m => !/^[0-9A-Z]{2}$/.test(m))) return { error: at + "enter up to four two-character modifiers, such as 59 or XS." };
    if (!l.dx.length || l.dx.length > 4 || l.dx.some(d => !DX_RE.test(d))) return { error: at + "enter one to four diagnosis codes with the decimal, such as K63.5." };
    c.lines.push(l);
  }
  return { claim: c };
}

// ── 1. Codes ────────────────────────────────────────────────────────────────
async function checkCodes(c, cpts) {
  const year = +c.month.slice(0, 4);
  const rel = (await db("pfs_releases?select=year,release&year=eq." + year))[0];
  if (!rel) return [{ status: "skip", found: "No CMS code list is saved for " + year + "." }];
  const source = { label: "CMS physician fee schedule " + rel.release.split("-")[0], url: PFS_PAGE };
  const rows = await db("pfs_codes?release=eq." + encodeURIComponent(rel.release) + "&code=in.(" + cpts.join(",") + ")&select=code,status");
  const st = new Map(rows.map(r => [r.code, r.status]));
  const out = [], good = [];
  for (const code of cpts) {
    const s = st.get(code);
    if (!s) out.push({ status: "unknown", found: code + " is not in the " + year + " CMS fee schedule.", action: "Check for a typing mistake or a deleted code. Some supplies and facility codes are not on this list." });
    else if (s === "B") out.push({ status: c.type === "medicare" ? "fix" : "look", found: "Medicare never pays " + code + " separately.", action: "It is included in the other services that day." + (c.type === "medicare" ? "" : " Check this payer's rule.") });
    else if (c.type === "medicare" && s === "N") out.push({ status: "fix", found: "Medicare does not cover " + code + ".", action: "Check whether a different code describes the service, and whether the patient was told in advance." });
    else if (c.type === "medicare" && s === "I") out.push({ status: "fix", found: "Medicare does not accept " + code + ".", action: "Medicare uses another code for this service. Find it before billing." });
    else good.push(code);
  }
  if (good.length) out.push({ status: "ok", found: list(good) + (good.length > 1 ? " are" : " is") + " on the " + year + " CMS code list." });
  return out.map(o => ({ ...o, source }));
}

// ── 2. Bundling ─────────────────────────────────────────────────────────────
const liveEdit = (text, col2, date) => String(text || "").split("|").filter(e => e.startsWith(col2 + ","))
  .map(e => { const [, from, to, indicator, why] = e.split(","); return { from, to, indicator, why: +why }; })
  // An edit whose end date equals its start date was withdrawn and never applied.
  .find(e => e.indicator !== "9" && e.to !== e.from && e.from <= date && (!e.to || date <= e.to));

async function checkBundling(c, cpts) {
  if (c.type === "medicaid") return [{ status: "skip", found: "Medicaid has its own bundling files, and they are not loaded." }];
  if (cpts.length < 2) return [{ status: "ok", found: "Only one procedure code, so there is nothing to bundle." }];
  const meta = (await db("ncci_meta?id=eq.1&select=version,reasons"))[0];
  if (!meta || !meta.version) return [{ status: "unknown", found: "The CMS bundling edits are not loaded." }];
  const rows = new Map((await db("ncci_edits?version=eq." + encodeURIComponent(meta.version) + "&col1=in.(" + cpts.join(",") + ")&select=col1,edits")).map(r => [r.col1, r.edits]));
  const source = { label: "CMS NCCI edits " + meta.version, url: NCCI_PAGE };
  const own = c.type === "commercial" ? NCCI_PAYERS.find(p => p.re.test(c.payer)) : null;
  const follows = c.type === "medicare" || !!own;
  const caveat = own ? " " + own.name + " tells providers to follow these edits." : follows ? "" : " This is a Medicare rule. Confirm that " + c.payer + " follows it.";
  const date = c.month.replace("-", "") + "01";   // edits start and end on quarter boundaries
  const mods = code => c.lines.filter(l => l.cpt === code).flatMap(l => l.mods);
  const out = [];
  for (const main of cpts) for (const sub of cpts) {
    if (main === sub) continue;
    const e = liveEdit(rows.get(main), sub, date);
    if (!e) continue;
    const why = (meta.reasons || [])[e.why];
    const found = "CMS bundles " + sub + " into " + main + "." + (why ? " CMS reason: " + why + "." : "") + caveat;
    const visit = isVisit(sub);
    const used = visit ? mods(sub).filter(m => VISIT_MODS.has(m)) : uniq([...mods(sub), ...mods(main)]).filter(m => PROC_MODS.has(m));
    if (e.indicator === "0") out.push({ status: follows ? "fix" : "look", found, action: "No modifier can separate these two. Remove " + sub + " if both were done in the same session." });
    else if (used.length) out.push({ status: "look", found, action: "Modifier " + list(used) + " can separate them. Confirm the notes show " + (visit ? "a visit beyond the usual work for the procedure." : "a separate site, session or lesion.") });
    else out.push({ status: follows ? "fix" : "look", found, action: (visit ? "If the notes show a separate visit, add the right modifier, such as 25, to " + sub + "." : "If the notes show a separate site, session or lesion, add the right modifier, such as 59 or XS, to " + sub + ".") + " If not, remove " + sub + "." });
  }
  if (!out.length) out.push({ status: "ok", found: "CMS has no active bundling edit between these codes." + (c.type === "medicare" ? "" : " " + c.payer + " may still have its own rules.") });
  return out.map(o => ({ ...o, source }));
}

// ── 3. Medical necessity (Original Medicare only) ───────────────────────────
async function checkNecessity(c) {
  if (c.type !== "medicare") return [{ status: "skip", found: "No saved medical policy for " + c.payer + ". Medicare policies are not used in its place." }];
  const macs = STATE_MACS.filter(m => m[2].includes(c.state));
  const pairs = [...new Map(c.lines.flatMap(l => l.dx.map(dx => [l.cpt + "|" + dx, { cpt: l.cpt, dx }]))).values()].slice(0, 40);
  const hits = (await Promise.all(pairs.map(async p => (await db("rpc/coverage_lookup", { p_state: c.state, p_cpt: p.cpt, p_icd10: p.dx })).map(r => ({ ...r, ...p }))))).flat();

  // Keep only policies from the contractor that handles this state's Part B claims, and only
  // those with a covered-diagnosis list. Without a list, "not listed" would mean nothing.
  const ids = uniq(hits.map(h => h.display_id)).filter(i => /^[AL]\d+$/.test(i || ""));
  const keep = new Set();
  if (ids.length) {
    const docs = await db("coverage_documents?display_id=in.(" + ids.join(",") + ")&status=eq.A&select=display_id,doc_type,doc_id,doc_version");
    await Promise.all(docs.map(async d => {
      const k = "doc_type=eq." + encodeURIComponent(d.doc_type) + "&doc_id=eq." + d.doc_id + "&doc_version=eq." + d.doc_version;
      const [j, dx] = await Promise.all([
        db("coverage_jurisdictions?" + k + "&select=contractor_name"),
        db("coverage_icd10?" + k + "&coverage=eq.COVERED&select=icd10_code&limit=1")
      ]);
      if (dx.length && j.some(x => /part b/i.test(x.contractor_name || "") && macs.some(m => m[1].test(x.contractor_name)))) keep.add(d.display_id);
    }));
  }

  const out = [], none = [];
  for (const cpt of uniq(c.lines.map(l => l.cpt))) {
    const mine = hits.filter(h => h.cpt === cpt && keep.has(h.display_id));
    if (!mine.length) { none.push(cpt); continue; }
    for (const l of c.lines.filter(x => x.cpt === cpt)) {
      const rows = mine.filter(h => l.dx.includes(h.dx));
      const yes = rows.find(h => h.icd_status === "COVERED"), no = rows.find(h => h.icd_status === "NONCOVERED"), ref = yes || no || rows[0];
      const source = { label: ref.display_id + " " + ref.title, url: ref.url };
      if (yes) out.push({ status: "ok", found: yes.dx + " is on the covered list for " + cpt + ".", source });
      else if (no) out.push({ status: "fix", found: no.dx + " is listed as not covered for " + cpt + ".", action: "Check the notes for a more accurate diagnosis. Only bill what is documented.", source });
      else if (l.dx.some(d => /^Z1[123](\.|$)/.test(d))) out.push({ status: "look", found: list(l.dx) + " is a screening diagnosis, so this local policy may not apply to " + cpt + ".", action: "Check the national Medicare screening rule for the right code, modifier and frequency.", source });
      else out.push({ status: "look", found: list(l.dx) + (l.dx.length > 1 ? " are" : " is") + " not on the covered list for " + cpt + ".", action: "Check the notes for a more accurate diagnosis, and read the policy. Only bill what is documented.", source });
    }
  }
  if (none.length) out.push({ status: "skip", found: "No local Medicare policy with a diagnosis list was found for " + list(none) + " in this state." });
  const seen = new Set();
  return out.filter(o => { const k = o.status + o.found; return seen.has(k) ? false : seen.add(k); });
}

// ── 4. What the team already recorded (Payer KB and denial log) ─────────────
// Exact payer name only: "Aetna" and "Aetna Medicare Advantage" follow different rules.
async function checkHistory(c, cpts) {
  const same = v => String(v || "").trim().toLowerCase() === (c.type === "medicare" ? "medicare" : c.payer.toLowerCase());
  const [kb, log] = await Promise.all([
    db("payer_kb?select=payer,auth_cpts,patterns,notes,updated_at"),
    db("denial_log?select=payer,code,cpt,outcome,logged_at&order=logged_at.desc&limit=1000")
  ]);
  const has = (text, cpt) => new RegExp("(^|[^A-Z0-9])" + cpt + "([^A-Z0-9]|$)", "i").test(text || "");
  const out = [];
  for (const cpt of cpts) {
    for (const k of kb.filter(x => same(x.payer))) {
      // Rows made automatically from the denial log would repeat the count below.
      if (/^created automatically from denial log/i.test(k.notes || "")) continue;
      if (!has(k.auth_cpts, cpt) && !has(k.patterns, cpt) && !has(k.notes, cpt)) continue;
      out.push({ status: "look", found: "Your Payer KB has a note for " + k.payer + " and " + cpt + (k.updated_at ? " (" + String(k.updated_at).slice(0, 10) + ")" : "") + ": " + ([k.notes, k.patterns].filter(Boolean).join(" ") || "listed under prior auth codes."),
        action: "Read this before sending. It is a team note, not a payer rule." });
    }
    const rows = log.filter(x => same(x.payer) && has(x.cpt, cpt));
    if (rows.length) {
      const lost = rows.filter(x => x.outcome === "lost").length, won = rows.filter(x => x.outcome === "won").length;
      out.push({ status: "look", found: "Your team logged " + rows.length + (rows.length > 1 ? " denials" : " denial") + " for " + cpt + " with this payer: " + list(uniq(rows.map(x => x.code))) + "." + (won + lost ? " Appeals won: " + won + ", lost: " + lost + "." : ""),
        action: "Fix what caused the earlier denial before sending." });
    }
  }
  return out;
}

const PRIOR_AUTH = c => [{ status: "skip", found: c.type === "medicare" ? "The Medicare prior authorization lists are not loaded." : "No saved prior auth list for " + c.payer + ".", action: "Check the payer's portal before billing." }];

module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }
  const { claim, error } = readClaim(req.body || {});
  if (error) return res.status(400).json({ error });

  const cpts = uniq(claim.lines.map(l => l.cpt));
  // One failed lookup must not hide the others, and must never look like a pass.
  const run = async (name, fn) => {
    try { return (await fn()).map(r => ({ name, ...r })); }
    catch (err) {
      console.error(JSON.stringify({ level: "error", ts: new Date().toISOString(), msg: "claim-check " + name, error: err.message }));
      return [{ name, status: "unknown", found: "The saved rules could not be read.", action: "Try again in a minute." }];
    }
  };
  const groups = await Promise.all([
    run("Codes", () => checkCodes(claim, cpts)),
    run("Bundling", () => checkBundling(claim, cpts)),
    run("Medical necessity", () => checkNecessity(claim)),
    run("Prior auth", async () => PRIOR_AUTH(claim)),
    run("Team history", () => checkHistory(claim, cpts))
  ]);
  const checks = groups.flat();
  const notChecked = groups.filter(g => g.some(x => x.status === "skip")).map(g => g[0].name);
  const worst = ["fix", "unknown", "look"].find(s => checks.some(x => x.status === s));
  return res.status(200).json({ verdict: worst || (notChecked.length ? "partial" : "ok"), notChecked, checks });
};
