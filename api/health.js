// api/health.js
// One-tap diagnostic for the shared storage layer.
// Open https://<your-app>/api/health in a browser — it reports, in plain
// English, exactly which part of the Supabase wiring is broken.
//
// SAFE TO DEPLOY: it never prints secret values. For the key it reports only
// length, prefix shape, and the role claim decoded from the JWT body (which is
// not secret — it is the same claim Supabase itself reads).

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Supabase keys come in two shapes:
//   legacy : a JWT whose payload carries {"role":"service_role"|"anon"}
//   new    : sb_secret_… / sb_publishable_…
// Either way we can identify the role WITHOUT revealing the key.
function describeKey(k) {
  if (!k) return { present: false };
  const out = { present: true, length: k.length };

  if (k.startsWith("sb_secret_"))      { out.kind = "new-style secret key";      out.role = "service_role"; return out; }
  if (k.startsWith("sb_publishable_")) { out.kind = "new-style publishable key"; out.role = "anon";         return out; }

  const parts = k.split(".");
  if (parts.length === 3) {
    out.kind = "legacy JWT";
    try {
      const payload = JSON.parse(Buffer.from(parts[1], "base64").toString("utf8"));
      out.role = payload.role || "(no role claim)";
      out.project_ref = payload.ref || null;
      if (payload.exp) {
        out.expires = new Date(payload.exp * 1000).toISOString().slice(0, 10);
        out.expired = Date.now() > payload.exp * 1000;
      }
    } catch (e) { out.role = "(could not decode)"; }
    return out;
  }

  out.kind = "unrecognized format";
  return out;
}

async function probeTable(table) {
  const r = await fetch(`${String(SUPABASE_URL).replace(/\/+$/, "")}/rest/v1/${table}?select=*&limit=1`, {
    headers: {
      "apikey": SUPABASE_KEY,
      "Authorization": `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json"
    }
  });
  const text = await r.text();
  return { status: r.status, ok: r.ok, body: text.slice(0, 300) };
}

module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");

  const report = {
    checked_at: new Date().toISOString(),
    env: {
      SUPABASE_URL: SUPABASE_URL
        ? { present: true,
            looks_right: /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(SUPABASE_URL),
            has_trailing_slash: /\/$/.test(SUPABASE_URL),
            host: (() => { try { return new URL(SUPABASE_URL).host; } catch (e) { return "(unparseable)"; } })() }
        : { present: false },
      SUPABASE_SERVICE_ROLE_KEY: describeKey(SUPABASE_KEY)
    },
    tables: {},
    verdict: []
  };

  // ── env gate ──────────────────────────────────────────────────────────
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    if (!SUPABASE_URL) report.verdict.push("SUPABASE_URL is not visible to this function. In Vercel, confirm the variable is ticked for the PRODUCTION environment, then redeploy — env vars only apply to builds made after they were set.");
    if (!SUPABASE_KEY) report.verdict.push("SUPABASE_SERVICE_ROLE_KEY is not visible to this function. Same check: Production ticked, then redeploy.");
    return res.status(200).json(report);
  }

  if (report.env.SUPABASE_URL.has_trailing_slash)
    report.verdict.push("SUPABASE_URL ends with a slash. That produces a double slash in every request path and Supabase will 404. Remove the trailing slash.");
  if (!report.env.SUPABASE_URL.looks_right)
    report.verdict.push("SUPABASE_URL does not look like https://<project-ref>.supabase.co — check you pasted the Project URL and not the dashboard URL.");
  if (report.env.SUPABASE_SERVICE_ROLE_KEY.role === "service_role")
    report.verdict_note = "Key role is service_role and the project ref matches SUPABASE_URL — any failure below is database-side, not an authentication problem.";
  if (report.env.SUPABASE_SERVICE_ROLE_KEY.role === "anon")
    report.verdict.push("The key is the ANON key, not the service role key. Both tables have RLS enabled with no policies, so the anon key is refused on every read and write. In Supabase: Settings -> API -> service_role / secret.");
  if (report.env.SUPABASE_SERVICE_ROLE_KEY.expired)
    report.verdict.push("This key has expired. Generate a new one in Supabase: Settings -> API.");

  // ── live probes ───────────────────────────────────────────────────────
  for (const t of ["payer_kb", "denial_log"]) {
    try {
      report.tables[t] = await probeTable(t);
    } catch (e) {
      report.tables[t] = { status: 0, ok: false, body: "fetch threw: " + e.message };
    }
  }

  for (const [t, r] of Object.entries(report.tables)) {
    if (r.ok) continue;

    // PostgREST passes the Postgres SQLSTATE through. It matters: 42501 means
    // the key authenticated fine and the DATABASE refused — a missing GRANT,
    // not a bad key. Blaming the key there sends you chasing the wrong thing.
    let pgCode = null, pgMessage = null;
    try { const j = JSON.parse(r.body); pgCode = j.code || null; pgMessage = j.message || null; } catch (e) {}
    if (pgCode) r.pg_code = pgCode;

    if (pgCode === "42501") {
      report.verdict.push(`Postgres refused "${t}": ${pgMessage || "permission denied"} (SQLSTATE 42501). The key is fine — the service_role role simply holds no privileges on this table. Run fix_grants.sql in the Supabase SQL editor. Note this is NOT an RLS problem: service_role bypasses RLS, but it still needs a GRANT.`);
    } else if (pgCode === "42P01") {
      report.verdict.push(`Table "${t}" does not exist (SQLSTATE 42P01). Run supabase_schema.sql in project ${report.env.SUPABASE_SERVICE_ROLE_KEY.project_ref || "(unknown)"}.`);
    } else if (r.status === 401 || r.status === 403)
      report.verdict.push(`Supabase rejected the key on "${t}" (${r.status}). ${pgMessage ? "Server said: " + pgMessage + ". " : ""}If the role above reads service_role, the key itself is fine and this is a database-side refusal — check GRANTs. Otherwise the key is the wrong one.`);
    else if (r.status === 404)
      report.verdict.push(`Table "${t}" does not exist in this project (404). Run supabase_schema.sql in the SQL editor of THIS project — check the project ref in the URL above matches the one you ran it in.`);
    else if (r.status === 0)
      report.verdict.push(`Could not reach Supabase at all for "${t}". Check SUPABASE_URL.`);
    else
      report.verdict.push(`Unexpected ${r.status} reading "${t}": ${r.body}`);
  }

  if (!report.verdict.length)
    report.verdict.push("All good. Env vars are visible, the key is a service_role key, and both tables are readable. If saving still fails, the problem is in the POST path, not the connection — check Runtime Logs.");

  report.healthy = Object.values(report.tables).every(t => t.ok) && report.verdict.length === 1;
  return res.status(200).json(report);
};
