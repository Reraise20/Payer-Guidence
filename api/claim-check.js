// api/claim-check.js
// Pre-bill claim check. Saved rules decide every result; no AI is called here.
//
//   POST /api/claim-check
//   { payer, plan: "fi"|"aso"|"ma", home_state: "y"|"n",
//     lines: [{ cpt, mod, dx, units }] }
//   → { verdict, sample, checks: [{ status, name, found, action }] }
//
// status / verdict: "fix" | "look" | "ok" | "unknown"
// Anything without a saved rule returns "unknown". It never guesses.
//
// SAMPLE RULES ONLY. Replace loadRules() with a Supabase read once the real
// NCCI, prior auth and policy tables exist. Nothing else needs to change.

const SAMPLE_RULES = {
  sample: true,
  payers: ["bcbs texas", "bcbs of texas", "blue cross blue shield of texas", "bcbstx"],
  codes: {
    "45378": "Diagnostic colonoscopy",
    "45380": "Colonoscopy with biopsy",
    "45385": "Colonoscopy with snare removal",
    "43235": "Diagnostic upper endoscopy",
    "43239": "Upper endoscopy with biopsy",
    "30520": "Septoplasty"
  },
  // modifier: true means 59 or XS on the bundled code can be valid
  bundles: [
    { main: "45380", bundled: "45378", modifier: false },
    { main: "45385", bundled: "45378", modifier: false },
    { main: "43239", bundled: "43235", modifier: false },
    { main: "45385", bundled: "45380", modifier: true }
  ],
  auth: ["30520"],
  diagnoses: {
    "45378": ["K62.5"],
    "45380": ["K63.5", "K62.5"],
    "45385": ["K63.5"],
    "43235": ["K21.00"],
    "43239": ["K21.00"],
    "30520": ["J34.2"]
  },
  records: {
    "30520": "Exam or scan findings, symptoms, and treatments already tried with how long each was used."
  }
};

async function loadRules() { return SAMPLE_RULES; }

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const clean = (v) => String(v === undefined || v === null ? "" : v).trim().toUpperCase();

const CPT_RE = /^([A-Z]\d{4}|\d{4}[A-Z]|\d{5})$/;
const DX_RE  = /^[A-Z]\d[0-9A-Z](\.[0-9A-Z]{1,4})?$/;
const MOD_RE = /^([0-9A-Z]{2}([ ,]+[0-9A-Z]{2}){0,3})?$/;

function readLines(raw) {
  if (!Array.isArray(raw) || !raw.length) return { error: "Add at least one procedure." };
  if (raw.length > 20) return { error: "Check up to 20 procedures at a time." };
  const lines = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i] || {};
    const l = { cpt: clean(r.cpt), mod: clean(r.mod), dx: clean(r.dx), units: Number(r.units) };
    const where = "Line " + (i + 1) + ": ";
    if (!CPT_RE.test(l.cpt)) return { error: where + "enter a valid CPT or HCPCS code." };
    if (!MOD_RE.test(l.mod)) return { error: where + "enter two-character modifiers, such as 59 or XS." };
    if (!DX_RE.test(l.dx)) return { error: where + "enter a valid diagnosis code with its decimal, such as K63.5." };
    if (!Number.isInteger(l.units) || l.units < 1 || l.units > 999) return { error: where + "units must be a whole number from 1 to 999." };
    l.mods = l.mod.split(/[ ,]+/).filter(Boolean);
    lines.push(l);
  }
  return { lines };
}

function checkClaim(claim, rules) {
  const { lines } = claim;
  const checks = [];
  const add = (status, name, found, action) => checks.push({ status, name, found, action: action || "" });

  const unknown = [...new Set(lines.filter(l => !has(rules.codes, l.cpt)).map(l => l.cpt))];
  const missing = unknown.join(", ");
  if (unknown.length) add("unknown", "Codes", missing + (unknown.length > 1 ? " are" : " is") + " not in the saved rules.", "Check by hand.");
  else add("ok", "Codes", lines.map(l => l.cpt + " " + rules.codes[l.cpt]).join("; ") + ".");

  let gap = "", next = "";
  if (!rules.payers.includes(String(claim.payer || "").trim().toLowerCase())) {
    gap = "No saved rules for this payer yet.";
    next = "Use Payer Guidance and confirm with the payer.";
  } else if (claim.home_state !== "y") {
    gap = "The member's home Blue plan sets these rules, not Texas.";
    next = "Look up the home plan with the BCBSTX out-of-area router.";
  } else if (claim.plan !== "fi" && claim.plan !== "aso") {
    gap = "Medicare Advantage rules are not loaded yet.";
    next = "Check this claim by hand.";
  }

  if (gap) {
    ["Bundling", "Prior auth", "Medical necessity", "Records"].forEach((n, i) => add("unknown", n, gap, i ? "" : next));
  } else {
    // A known problem is always shown, even when another code has no saved rule.
    const hits = rules.bundles.filter(b => lines.some(l => l.cpt === b.main) &&
      lines.some(l => l.cpt === b.bundled && !(b.modifier && l.mods.some(m => m === "59" || m === "XS"))));
    hits.forEach(b => add("fix", "Bundling", b.bundled + " is bundled into " + b.main + ".",
      b.modifier ? "If the chart shows separate lesions, add 59 or XS to " + b.bundled + ". If not, remove " + b.bundled + "."
                 : "Remove " + b.bundled + ". The diagnostic part is already included."));
    const unlocked = rules.bundles.filter(b => b.modifier && !hits.includes(b) &&
      lines.some(l => l.cpt === b.main) && lines.some(l => l.cpt === b.bundled));
    unlocked.forEach(b => add("look", "Bundling", b.bundled + " has a modifier that separates it from " + b.main + ".",
      "Confirm the chart documents separate lesions."));
    if (unknown.length) add("unknown", "Bundling", "No saved bundling rules for " + missing + ".");
    else if (!hits.length && !unlocked.length) add("ok", "Bundling", "No conflict found in the saved rules.");

    const auth = [...new Set(lines.filter(l => rules.auth.includes(l.cpt)).map(l => l.cpt))];
    if (auth.length) add("look", "Prior auth", auth.join(", ") + " may need prior auth.", "Confirm the approval covers the CPT, place and date, and put the number in box 23.");
    if (unknown.length) add("unknown", "Prior auth", "No saved prior auth rule for " + missing + ".");
    else if (!auth.length) add("ok", "Prior auth", "Not on the saved prior auth list.");

    const dx = lines.filter(l => has(rules.diagnoses, l.cpt) && !rules.diagnoses[l.cpt].includes(l.dx));
    dx.forEach(l => add("look", "Medical necessity", l.dx + " is not listed for " + l.cpt + ".", "Check the chart for a more accurate diagnosis. Only bill what is documented."));
    if (unknown.length) add("unknown", "Medical necessity", "No saved policy for " + missing + ".");
    else if (!dx.length) add("ok", "Medical necessity", "Each diagnosis matches the saved policy for its CPT.");

    const rec = [...new Set(lines.filter(l => has(rules.records, l.cpt)).map(l => l.cpt))];
    rec.forEach(c => add("look", "Records", "Have these ready for " + c + ".", rules.records[c]));
    if (unknown.length) add("unknown", "Records", "No saved checklist for " + missing + ".");
    else if (!rec.length) add("ok", "Records", "No extra records listed.");
  }

  const verdict = ["fix", "unknown", "look", "ok"].find(s => checks.some(c => c.status === s));
  return { verdict, sample: !!rules.sample, checks };
}

module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }
  const body = req.body || {};
  if (!String(body.payer || "").trim()) return res.status(400).json({ error: "Choose a payer." });
  const read = readLines(body.lines);
  if (read.error) return res.status(400).json({ error: read.error });
  try {
    const rules = await loadRules();
    return res.status(200).json(checkClaim({ payer: body.payer, plan: body.plan, home_state: body.home_state, lines: read.lines }, rules));
  } catch (err) {
    console.error(JSON.stringify({ level: "error", ts: new Date().toISOString(), msg: "Claim check failed", error: err.message }));
    return res.status(503).json({ error: "The claim check is unavailable. Try again.", retryable: true });
  }
};
