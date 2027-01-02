// api/claim-check.js
// Pre-bill claim check.
//   Saved CMS data (no AI): codes, bundling, units, place of service, and medical necessity for Original Medicare.
//   Live payer policy (see _policy.js): coverage and prior auth for other payers.
//   Original Medicare prior auth (see _medicare.js): CMS's own code lists, read live without AI.
//   The page asks for the live parts separately with { live: "policy"|"auth", cpt }, one code at a time.
//
//   POST /api/claim-check
//   { type: "medicare"|"ma"|"commercial"|"medicaid", payer, state: "texas", month: "2027-01",
//     lines: [{ cpt, mod, dx }] }            dx may hold several codes, separated by commas
//   → { checks: [{ status, name, found, action, source }], live: [{ kind, cpt, name }] }
//
// status: "fix" | "look" | "ok" | "unknown" (should have run but could not) | "skip" (no saved rules)
// A check without saved rules is reported as not checked. It is never guessed.
//
// Tables, all kept current by the sync jobs in the Denial-Analyser repo:
//   ncci_meta, ncci_edits        CMS bundling edits (quarterly)
//   pfs_releases, pfs_codes      CMS physician fee schedule codes, and the settings they fit
//   coverage_*, coverage_lookup  Medicare local coverage policies (weekly)

const { livePolicy, Gap, STATES, POS } = require("./_policy.js");
const { medicareAuth } = require("./_medicare.js");

const NCCI_PAGE = "https://www.cms.gov/medicare/coding-billing/national-correct-coding-initiative-ncci-edits/medicare-ncci-procedure-procedure-ptp-edits";
const MUE_PAGE  = "https://www.cms.gov/medicare/coding-billing/national-correct-coding-initiative-ncci-edits/medicare-ncci-medically-unlikely-edits-mues";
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
  const c = { type: String(b.type || ""), payer: String(b.payer || "").trim().slice(0, 120), state: String(b.state || "").trim().toLowerCase(), month: String(b.month || ""), pos: String(b.pos || "") };
  if (!TYPES.includes(c.type)) return { error: "Choose a payer type." };
  if (c.type !== "medicare" && !c.payer) return { error: "Choose a payer." };
  if (c.type === "medicare" && !STATE_MACS.some(m => m[2].includes(c.state))) return { error: "Choose the state. Medicare coverage policies depend on it." };
  if (c.type === "medicaid" && !Object.hasOwn(STATES, c.state)) return { error: "Choose the state. Each state has its own Medicaid rules." };
  if (c.pos && !Object.hasOwn(POS, c.pos)) return { error: "Choose a place of service from the list." };
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(c.month)) return { error: "Choose the month of service." };
  const raw = Array.isArray(b.lines) ? b.lines : [];
  if (!raw.length) return { error: "Add at least one procedure." };
  if (raw.length > 20) return { error: "Check up to 20 procedures at a time." };
  c.lines = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i] || {}, at = "Line " + (i + 1) + ": ";
    const l = { cpt: split(r.cpt).join(""), mods: split(r.mod), dx: uniq(split(r.dx)), units: r.units === undefined || r.units === "" ? 1 : Number(r.units) };
    if (!CPT_RE.test(l.cpt)) return { error: at + "enter a valid CPT or HCPCS code." };
    if (!Number.isInteger(l.units) || l.units < 1 || l.units > 9999) return { error: at + "enter the units as a whole number, such as 1." };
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

// ── 3. Units (CMS medically unlikely edits) ─────────────────────────────────
// All lines are treated as one date of service.
async function checkUnits(c, cpts) {
  if (c.type === "medicaid") return [{ status: "skip", found: "Medicaid has its own unit limits, and they are not loaded." }];
  const quarter = c.month.slice(0, 4) + "Q" + Math.ceil(+c.month.slice(5) / 3);
  let rel;
  try { rel = (await db("mue_releases?select=release&quarter=eq." + quarter))[0]; }
  catch (e) { if (!/: 404$/.test(e.message)) throw e; }   // the table is not there yet
  if (!rel) return [{ status: "skip", found: "CMS unit limits for " + quarter.slice(4) + " " + quarter.slice(0, 4) + " are not saved." }];
  const rows = new Map((await db("mue_limits?release=eq." + encodeURIComponent(rel.release) + "&code=in.(" + cpts.join(",") + ")&select=code,units,mai")).map(r => [r.code, r]));
  const source = { label: "CMS unit limits (MUE) " + quarter.slice(4) + " " + quarter.slice(0, 4), url: MUE_PAGE };
  const medicare = c.type === "medicare", caveat = medicare ? "" : " This is a Medicare limit. Confirm that " + c.payer + " follows it.";
  const n = (k, w) => k + " " + w + (k === 1 ? "" : "s"), out = [], good = [], none = [];
  for (const code of cpts) {
    const lines = c.lines.filter(l => l.cpt === code), total = lines.reduce((t, l) => t + l.units, 0), top = Math.max(...lines.map(l => l.units)), m = rows.get(code);
    if (!m) { none.push({ code, total }); continue; }
    const perLine = m.mai === 1, billed = perLine ? top : total;
    if (billed <= m.units) { good.push(code + " (" + total + " billed, limit " + m.units + (perLine ? " per line" : " per day") + ")"); continue; }
    const mods = lines.flatMap(l => l.mods), sides = mods.includes("50") || (mods.includes("LT") && mods.includes("RT"));
    const action = m.units === 0 ? "CMS allows no units of this code on a professional claim. Check the code."
      : sides && total === 2 && m.units === 1 ? "If both sides were done, Medicare wants one line with modifier 50 and 1 unit."
      : perLine ? "Correct the units if they are wrong. If the notes support them all, split them onto separate lines with the modifier that fits, such as 76, 91 or 59."
      : m.mai === 2 ? "Correct the units. This is a fixed daily limit: a modifier will not get past it, and an appeal for the extra units is not expected to work."
      : "Correct the units if they are wrong. A modifier will not get past this daily limit. If every unit was done and needed, expect a denial and appeal with the records.";
    out.push({ status: medicare ? "fix" : "look", found: code + " has " + n(billed, "unit") + (perLine ? " on one line" : " for the day") + ". The CMS limit is " + m.units + (perLine ? " per line." : " per day.") + " Extra units are often denied as CARC 151." + caveat, action });
  }
  const many = none.filter(x => x.total > 1).map(x => x.code), one = none.filter(x => x.total <= 1).map(x => x.code);
  if (many.length) out.push({ status: "unknown", found: "CMS publishes no unit limit for " + list(many) + ". Some limits are kept confidential.", action: "Confirm the notes support the units billed." });
  if (good.length) out.push({ status: "ok", found: "Within the CMS limit: " + list(good) + "." });
  if (one.length) out.push({ status: "ok", found: "1 unit of " + list(one) + ". CMS publishes no limit for " + (one.length > 1 ? "these codes." : "this code.") });
  return out.map(o => ({ ...o, source }));
}

// ── 4. Place of service (CMS fee schedule setting flags) ────────────────────
// Facility or not follows the Medicare Claims Processing Manual, chapter 12, section 20.4.2.
const FACILITY = new Set(["19", "21", "22", "23", "24", "31"]), HOSPITAL = new Set(["19", "21", "22", "23"]);
// Payers whose own published policy denies codes on these flags.
const POS_PAYERS = [
  { re: /united ?health|\buhc\b/i, not: /community|medicaid/i, type: "commercial", name: "UHC",
    office: true, facility: ["21"],                       // its facility rule names POS 21 only
    except: c => /^(90[78]\d\d|961\d\d)$/.test(c),       // it excludes mental health codes
    url: "https://www.uhcprovider.com/content/dam/provider/docs/public/policies/comm-reimbursement/COMM-Procedure-and-Place-of-Service-Policy.pdf" }
];

async function checkPlace(c, cpts) {
  const { pos } = c, year = +c.month.slice(0, 4), where = "POS " + pos + " (" + POS[pos].replace(" (ASC)", "") + ")";
  if (pos === "02" || pos === "10") return [{ status: "skip", found: "CMS setting flags do not cover telehealth.", action: "Check that the payer allows this code by telehealth." }];
  const rel = (await db("pfs_releases?select=year,release&year=eq." + year))[0];
  const gone = [{ status: "skip", found: "CMS setting flags for " + year + " are not saved." }];
  if (!rel) return gone;
  let rows;
  try { rows = await db("pfs_codes?release=eq." + encodeURIComponent(rel.release) + "&code=in.(" + cpts.join(",") + ")&select=code,status,na,na26,pctc"); }
  catch (e) { if (/: 400$/.test(e.message)) return gone; throw e; }   // the columns are not there yet
  if (rows.length && rows.every(r => r.na === null)) return gone;
  const source = { label: "CMS physician fee schedule " + rel.release.split("-")[0], url: PFS_PAGE };
  const info = new Map(rows.map(r => [r.code, r])), medicare = c.type === "medicare", facility = FACILITY.has(pos), hospital = HOSPITAL.has(pos);
  const payer = POS_PAYERS.find(p => p.type === c.type && p.re.test(c.payer) && !p.not.test(c.payer));
  const caveat = medicare ? "" : " This is a Medicare flag. Confirm that " + c.payer + " follows it.";
  const out = [], good = [], none = [];
  for (const code of cpts) {
    // CPT wording names the setting for these visit codes.
    if (/^992(0[2-5]|1[1-5])$/.test(code) && pos === "21") { out.push({ status: "look", found: code + " is an office or outpatient visit, but POS 21 is an inpatient hospital.", action: "For an inpatient visit, use the hospital visit codes, such as 99221 to 99233. If the patient was not admitted, correct the POS.", source: undefined }); continue; }
    if (/^9928[1-5]$/.test(code) && facility && pos !== "23") { out.push({ status: "look", found: code + " is an emergency department visit, but the claim has " + where + ".", action: "If the patient was seen in the emergency room, use POS 23. If not, use the visit code for that setting.", source: undefined }); continue; }
    const r = info.get(code);
    if (!r || r.na === null || !/^[ARTC]$/.test(r.status)) { none.push(code); continue; }
    let bad = 0;
    for (const l of c.lines.filter(x => x.cpt === code)) {
      const pro = l.mods.includes("26"), tc = l.mods.includes("TC"), flag = pro && r.na26 !== null ? r.na26 : r.na;
      const own = payer && !payer.except(code) && (facility ? payer.facility.includes(pos) : payer.office) ? payer : null;
      const add = (status, found, action) => { bad++; out.push({ status, found: found + (own ? " " + own.name + " says it does not pay codes with this flag here." : caveat), action, source: own ? { label: own.name + " place of service policy", url: own.url } : source }); };
      if (facility && flag.includes("F")) {
        const hard = own || (medicare && hospital) ? "fix" : "look";
        if (r.pctc === "1" && !tc && !pro) add(hard, code + " has no modifier 26 with " + where + ". Without it, the claim also bills the equipment and staff, which belong to the facility.", "If you are billing only the doctor's reading, add modifier 26. If the test was done in the office, correct the POS.");
        else if (/^[134]$/.test(r.pctc) && !pro) add(hard, code + (tc ? " with modifier TC" : "") + " bills the equipment and staff. With " + where + ", the facility bills that part.", "Check the POS. If it is right, bill only the doctor's part, if there is one.");
        else if (r.pctc === "5") add(hard, code + " is work done by staff under the doctor. With " + where + ", the facility bills it.", "Check the POS. If it is right, remove " + code + " from the doctor's claim.");
        else add(own ? "fix" : "look", "CMS marks " + code + " as rarely or never done in a facility. The claim has " + where + ".", "Check the POS and the code against the notes.");
      } else if (!facility && flag.includes("N")) add(own ? "fix" : "look", "CMS marks " + code + " as rarely or never done outside a facility. The claim has " + where + ", so it can deny as CARC 5.", "Check where the service was done, and correct the POS if it is wrong. Only bill what is documented.");
    }
    if (!bad) good.push(code);
  }
  if (good.length) out.push({ status: "ok", found: "CMS has no flag against " + list(good) + " with " + where + "." + (pos === "24" ? " The surgery center's own covered list is not checked." : ""), source });
  if (none.length) out.push({ status: "skip", found: "CMS has no setting flag for " + list(none) + ".", source });
  const seen = new Set();
  return out.filter(o => { const k = o.status + o.found; return seen.has(k) ? false : seen.add(k); });
}

// ── 5. Medical necessity (Original Medicare only) ───────────────────────────
async function checkNecessity(c) {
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

module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  // TEMP-PROBE: preview only, remove before merge.
  if (process.env.VERCEL_ENV === "preview" && req.method === "GET" && /^https:\/\/[a-z0-9.-]*(priorityhealth|careoregon|cigna|molinahealthcare|molinaclinicalpolicy|hcsc|bcbstx|bcbsfl)\.(com|org)\//.test(req.query.raw || "")) {
    const r = await fetch(req.query.raw, { headers: { "User-Agent": "Mozilla/5.0 (compatible; PayerIQ-Pro/1.0)" } }), t = await r.text(), a = +req.query.at || 0;
    return res.status(200).json({ s: r.status, url: r.url, type: r.headers.get("content-type"), len: t.length, hits: req.query.re ? [...t.matchAll(new RegExp(req.query.re, "gi"))].slice(0, 40).map(m => t.slice(Math.max(0, m.index - 80), m.index + 220)) : undefined, text: req.query.re ? undefined : t.slice(a, a + 6000) });
  }
  if (process.env.VERCEL_ENV === "preview" && req.method === "GET" && req.query.payer) {
    const q = req.query, t0 = Date.now(), logs = [], real = console.log;
    console.log = x => { logs.push(String(x).slice(0, 3500)); real(x); };
    const rows = await Promise.all(String(q.cpt).split(",").map(c => { const [cpt, dx] = c.split(":"); return livePolicy({ kind: q.kind || "policy", type: q.type || "commercial", payer: q.payer, state: q.state || "", cpt, dx, month: "2027-01", pos: "24" }).catch(e => ({ status: "ERR", found: e.message })).then(r => ({ cpt, ms: Date.now() - t0, ...r })); }));
    console.log = real;
    return res.status(200).json({ rows, logs: q.log ? logs.filter(l => new RegExp(q.log).test(l)) : undefined });
  }
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }
  const { claim, error } = readClaim(req.body || {});
  if (error) return res.status(400).json({ error });

  const cpts = uniq(claim.lines.map(l => l.cpt));
  const kind = (req.body || {}).live;
  if (kind) {
    const cpt = String(req.body.cpt || "").toUpperCase();
    if (!["policy", "auth"].includes(kind) || !cpts.includes(cpt)) return res.status(400).json({ error: "Unknown live check." });
    const name = kind === "auth" ? "Prior auth" : "Medical necessity";
    try {
      if (kind === "auth" && claim.type === "medicare") return res.status(200).json({ name, cpt, live: true, ...(await medicareAuth({ cpt, state: claim.state, month: claim.month, pos: claim.pos })) });
      const dx = uniq(claim.lines.filter(l => l.cpt === cpt).flatMap(l => l.dx)).join(", ");
      return res.status(200).json({ name, cpt, live: true, ...(await livePolicy({ kind, type: claim.type, payer: claim.type === "medicare" ? "Original Medicare" : claim.payer.replace(/[^\w &.,'()\/-]/g, ""), state: claim.state, cpt, dx, month: claim.month, pos: claim.pos })) });
    } catch (err) {
      if (!(err instanceof Gap)) console.error(JSON.stringify({ level: "error", ts: new Date().toISOString(), msg: "claim-check live " + kind, error: err.message }));
      return res.status(200).json({ name, cpt, live: true, status: "unknown", found: err instanceof Gap ? err.message : "The live policy check did not finish.", action: "Try again in a minute, or check the payer's site." });
    }
  }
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
    run("Units", () => checkUnits(claim, cpts)),
    ...(claim.pos ? [run("Place of service", () => checkPlace(claim, cpts))] : []),
    ...(claim.type === "medicare" ? [run("Medical necessity", () => checkNecessity(claim))] : [])
  ]);
  const checks = groups.flat();
  // What the page still has to ask for live, one request each.
  const kinds = claim.type === "medicare" ? ["auth"] : ["policy", "auth"];
  const live = cpts.slice(0, 6).flatMap(cpt => kinds.map(kind => ({ kind, cpt, name: kind === "auth" ? "Prior auth" : "Medical necessity" })));
  for (const cpt of cpts.slice(6)) checks.push({ name: "Live policy", status: "skip", found: cpt + " was not checked live. Up to six codes are checked at a time." });
  return res.status(200).json({ checks, live });
};
