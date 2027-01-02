// api/_medicare.js  (the underscore keeps Vercel from making this its own function)
// Prior auth for Original Medicare. No AI: CMS publishes short code lists, and this file reads them live.
//   hospital  Hospital outpatient departments, every state. A condition of payment.
//   asc       Surgery centers in some states (demonstration, 2026 on). Without it, the claim is held for review.
//   wiser     WISeR model, some states (2026 to 2031). Without it, the claim is held for review.
// The states and start dates of the surgery center list are read from the list itself.
// A list that did not open, or does not look complete, can never lead to a pass.

const { open, STATES, _test: { mentions } } = require("./_policy.js");

const DOC = "https://www.cms.gov/files/document/";
const LISTS = {
  hospital: { name: "hospital outpatient list", label: "CMS hospital outpatient prior auth list", url: DOC + "opd-services-require-prior-authorization.pdf", min: 40 },
  asc:      { name: "surgery center list", label: "CMS surgery center prior auth list", url: DOC + "services-list-asc-pa-demonstration.pdf", min: 25 },
  wiser:    { name: "WISeR list", label: "CMS WISeR guide, Appendix A", url: "https://www.cms.gov/priorities/innovation/files/wiser-provider-supplier-guide.pdf", min: 35 }
};
const WISER_STATES = ["arizona", "new jersey", "ohio", "oklahoma", "texas", "washington"], WISER_FROM = 202601, WISER_TO = 203112;
const WISER_POS = ["", "11", "12", "19", "22", "24"];
// 2027 OPPS final rule: joins the hospital list on July 1, 2027. The list itself may be updated later than that.
const BOTOX_2027 = { from: 202707, codes: ["64611", "64616", "64617", "64642", "64644", "64646", "64647", "J0589"], label: "CMS 2027 hospital outpatient final rule", url: "https://www.cms.gov/newsroom/press-releases/medicare-outpatient-final-rule-expands-surgical-options-lowers-out-pocket-costs-340b-drugs" };
const MONTHS = "january february march april may june july august september october november december".split(" ");
const DATE = /on or after\s+(january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2},?\s+(20\d\d)/gi;
const ym = m => +m[2] * 100 + MONTHS.indexOf(m[1].toLowerCase()) + 1;
const CODE = /(?<![\dA-Z$.,-])(?:[1-9]\d{4}|[CJQ]\d{4})(?![\dA-Z])/g;
const count = t => new Set(t.match(CODE) || []).size;

// Is the code on the list? "gone" means it is only named in a note that says it was removed.
function find(text, code) {
  let gone = false, named = null;
  for (const m of text.matchAll(new RegExp("(?<![0-9A-Z])" + code + "(?![0-9A-Z])", "g"))) {
    const before = text.slice(Math.max(0, m.index - 12), m.index), after = text.slice(m.index, m.index + 1200);
    const note = /(\bCPT|\bHCPCS|\bcodes?|\band|\bor|,|-)\s*$/i.test(before);
    // "Removed" has to be about this code, so it must come before the next CPT or HCPCS note.
    if (note && /^(?:(?!\b(?:CPT|HCPCS)\b)[\s\S])*?\bremoved\b/.test(after)) { gone = true; continue; }
    const hit = { at: m.index, note, row: text.slice(m.index, m.index + 200).split("\n")[0].replace(/\s+/g, " ").replace(/^(\w{5})[a-z]\b/, "$1").trim() };
    if (!note) return hit;   // the code's own row
    named = named || hit;    // only named in a sentence so far
  }
  return named || (gone ? { gone: true } : null);
}
// The start date printed above this place in the list.
function startAt(text, at) {
  let from = 0;
  for (const m of text.matchAll(DATE)) { if (m.index > at) break; from = ym(m); }
  return from;
}
// "For Texas, Arizona, and Ohio, beginning for dates of service on or after February 16, 2026."
function ascStates(text) {
  const out = {};
  for (const m of text.matchAll(/\bFor\s+([A-Z][A-Za-z ,\n]{3,220}?),?\s+beginning[\s\S]{0,60}?on or after\s+([A-Za-z]+)\s+\d{1,2},?\s+(20\d\d)/g)) {
    const from = ym([0, m[2], m[3]]), names = m[1].replace(/\s+/g, " ").toLowerCase();
    for (const s of Object.keys(STATES)) if (new RegExp("\\b" + s + "\\b").test(s === "virginia" ? names.replace(/west virginia/g, "") : names)) out[s] = from;
  }
  return out;
}
// Appendix A has the codes that need approval. Appendix C has related codes that do not.
// It is read up to Appendix C, because notes inside Appendix A mention Appendix B. Appendix B only has diagnoses.
function appendixA(text) {
  const heads = [...text.matchAll(/Appendix\s+A[.:]?\s+WISeR\s+Select/gi)].map(m => m.index);
  let best = "";
  for (const at of heads) {
    const end = text.slice(at + 20).search(/Appendix\s+C[.:]?\s+WISeR\s+Associated/i), part = end < 0 ? "" : text.slice(at, at + 20 + end);
    if (count(part) > count(best) && count(part) <= 150) best = part;
  }
  return best;
}

const cache = new Map();
async function load(key) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.text;
  const trail = [], l = LISTS[key];
  let text = "";
  for (let i = 0; i < 2 && !text; i++) {
    const doc = await open(l.url, ["cms.gov"], Date.now() + 14000, trail).catch(e => { trail.push("failed " + String(e.message).slice(0, 60)); return null; });
    text = doc ? (key === "wiser" ? appendixA(doc.text) : doc.text) : "";
  }
  const ok = count(text) >= l.min && (key !== "asc" || Object.keys(ascStates(text)).length >= 5) && (key !== "hospital" || [...text.matchAll(DATE)].length > 0);
  console.log(JSON.stringify({ level: ok ? "info" : "error", ts: new Date().toISOString(), msg: "medicare auth list", list: key, ok, codes: [...new Set(text.match(CODE) || [])].join(" ").slice(0, 900), states: key === "asc" ? ascStates(text) : undefined, trail }));
  if (!ok) return null;
  cache.set(key, { at: Date.now(), text });
  return text;
}

async function medicareAuth({ cpt, state, month, pos = "" }) {
  const at = +month.replace("-", ""), src = l => ({ label: l.label, url: l.url });
  if (/^[AEKL]\d{4}$/.test(cpt)) return { status: "skip", found: "Medicare has separate prior auth lists for equipment, supplies and ambulance trips, and they are not checked here.", action: "Check " + cpt + " with the Medicare contractor." };
  const hospital = pos === "19" || pos === "22";
  const use = [];
  if (!pos || hospital || pos === "23") use.push("hospital");
  if (!pos || pos === "24") use.push("asc");
  if (WISER_STATES.includes(state) && WISER_POS.includes(pos) && at >= WISER_FROM && at <= WISER_TO) use.push("wiser");
  const where = state.replace(/\b[a-z]/g, c => c.toUpperCase()).replace(" Of ", " of ");
  if (!use.length) return { status: "ok", found: pos === "21" ? "Medicare's prior auth programs for procedures do not cover inpatient stays." : "Medicare has no prior auth program for procedures with POS " + pos + " in " + where + ".", source: WISER_POS.includes(pos)
    ? { label: "CMS WISeR model (states covered)", url: "https://www.cms.gov/priorities/innovation/innovation-models/wiser" }
    : { label: "CMS hospital outpatient prior auth program", url: "https://www.cms.gov/data-research/monitoring-programs/medicare-fee-service-compliance-programs/prior-authorization-pre-claim-review-initiatives/prior-authorization-certain-hospital-outpatient-department-opd-services" } };

  const text = Object.fromEntries(await Promise.all(use.map(async k => [k, await load(k)])));
  const on = {}, clear = [], missing = [];
  for (const k of use) {
    if (k === "asc" && text.asc) { const from = ascStates(text.asc)[state]; if (!from || at < from) { clear.push(k); continue; } }
    if (!text[k]) {
      if (!(k === "hospital" && at >= BOTOX_2027.from && BOTOX_2027.codes.includes(cpt))) { missing.push(k); continue; }
    }
    const hit = text[k] ? find(text[k], cpt) : null;
    if (hit && !hit.gone && !(k === "hospital" && startAt(text[k], hit.at) > at)) on[k] = { quote: hit.row, source: src(LISTS[k]), note: hit.note };
    else if (k === "hospital" && at >= BOTOX_2027.from && BOTOX_2027.codes.includes(cpt)) on[k] = { quote: "", source: src(BOTOX_2027) };
    else clear.push(k);
  }
  const pair = /^(6461[1-7]|6464[2-7]|J058[5-9])$/.test(cpt) ? " For Botox-type drugs, it applies only when the drug and the injection are billed together." : "";
  const gap = missing.length ? " CMS's " + missing.map(k => LISTS[k].name).join(" and ") + " could not be read." : "";
  const held = "Approval is optional, but without it Medicare holds the claim for review before paying.";

  if (on.hospital && pos === "23") return { ...on.hospital, status: "look", found: cpt + " needs prior auth in a hospital outpatient department. Emergency claims are excluded when the hospital marks them as emergency." + pair, action: "Confirm with the hospital that it was billed as an emergency." };
  if (on.hospital && hospital) return { ...on.hospital, status: "look", found: cpt + " needs Medicare prior auth in a hospital outpatient department." + pair, action: "The hospital gets this approval, unless CMS has exempted it. Confirm it before billing: if the hospital's claim is not paid, the doctor's claim is not paid either." };
  if (on.asc && pos === "24") return { ...on.asc, status: "look", found: cpt + " is in Medicare's surgery center prior auth program in " + where + ". " + held + pair, action: "Ask the surgery center if it has the approval." };
  if (!pos && (on.hospital || on.asc)) {
    const parts = [on.hospital && "in a hospital outpatient department", on.asc && "in a surgery center in " + where, on.wiser && "in the office too, under WISeR"].filter(Boolean);
    return { ...(on.hospital || on.asc), status: "look", found: cpt + " is on Medicare's prior auth list " + parts.join(", and ") + "." + pair + gap, action: "Choose the place of service above to get the exact rule." };
  }
  // The guide names some codes only to say they belong to another program.
  if (on.wiser && on.wiser.note) return { status: "look", found: "Medicare's WISeR guide names " + cpt + " only in a note, not as a code on its list. It probably does not need approval here.", action: "Read the note in Appendix A to be sure.", source: on.wiser.source };
  if (on.wiser) return { ...on.wiser, status: "look", found: cpt + " is in Medicare's WISeR program in " + where + ". " + held + " Some codes count only for certain diagnoses.", action: "Check if approval was requested. If not, have the records ready." };
  if (missing.length) return { status: "unknown", found: gap.trim(), action: "Try again in a minute, or open the list and look for " + cpt + ".", source: src(LISTS[missing[0]]) };
  // Nothing applies. Name only what was checked.
  const first = clear[0];
  const names = clear.map(k => k === "asc" && !ascStates(text.asc)[state] ? "surgery center program (" + where + " is not in it)" : LISTS[k].name);
  const notOn = clear.filter(k => !(k === "asc" && (!ascStates(text.asc)[state] || at < ascStates(text.asc)[state])));
  const found = !notOn.length ? "Medicare's surgery center prior auth program does not apply in " + where + " for this month."
    : cpt + " is not on Medicare's " + names.filter((_, i) => notOn.includes(clear[i])).join(" or ") + "." + (pos === "11" || pos === "12" ? " The hospital and surgery center programs do not apply here." : "");
  return { status: "ok", found, source: src(LISTS[notOn[0] || first]) };
}

module.exports = { medicareAuth, _test: { find, startAt, ascStates, appendixA, count, cache } };
