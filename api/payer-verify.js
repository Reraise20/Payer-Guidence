// api/payer-verify.js — Persistent payer enrollment verification history
// shared across the team via Supabase. Reads SUPABASE_URL and
// SUPABASE_SERVICE_ROLE_KEY from Vercel environment variables.
//
// GET  /api/payer-verify?npi=1234567890       → list verifications for an NPI
// GET  /api/payer-verify?npi=...&history=1    → full audit trail for that NPI
// GET  /api/payer-verify?selftest=1           → diagnose config / missing table
// POST /api/payer-verify  body:{npi, payer_code, status, verified_by, notes?}

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const VALID_STATUSES = new Set(["contracted", "not_contracted", "pending", "unchecked"]);

function sbHeaders(extra) {
  return Object.assign({
    "apikey": SUPABASE_KEY,
    "Authorization": "Bearer " + SUPABASE_KEY,
    "Content-Type": "application/json"
  }, extra || {});
}

function envErr(res) {
  return res.status(500).json({
    error: "Supabase not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Vercel env vars.",
    verifications: []
  });
}

// Turn a raw PostgREST error body into something an AR lead can act on,
// instead of a bare "Supabase: {...}" blob.
function explainSupabaseError(status, rawText) {
  let detail = rawText;
  let code = "";
  try {
    const j = JSON.parse(rawText);
    detail = j.message || j.error || rawText;
    code = j.code || "";
  } catch (e) { /* keep rawText */ }

  const d = String(detail || "");

  // Table was never created
  if (code === "42P01" || /does not exist/i.test(d) && /payer_verifications/i.test(d)) {
    return "The payer_verifications table does not exist in Supabase. Run supabase_payer_verifications.sql in the Supabase SQL editor, then try again.";
  }
  // Upsert target has no unique index on (npi, payer_code)
  if (code === "42P10" || /no unique or exclusion constraint/i.test(d)) {
    return "The payer_verifications table is missing its unique index on (npi, payer_code), so the upsert cannot run. Run the CREATE UNIQUE INDEX statement in supabase_payer_verifications.sql.";
  }
  // Bad / rotated service role key
  if (status === 401 || /JWT|api key/i.test(d)) {
    return "Supabase rejected the credentials. Check SUPABASE_SERVICE_ROLE_KEY in the Vercel environment variables (it must be the service role key, not the anon key).";
  }
  return "Supabase (" + status + (code ? " / " + code : "") + "): " + d.slice(0, 300);
}

export default async function handler(req, res) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return envErr(res);

  try {
    // ── GET ?selftest=1 : is the storage actually usable right now? ─────────
    if (req.method === "GET" && req.query.selftest) {
      const checks = {};
      checks.env = { supabase_url: !!SUPABASE_URL, service_role_key: !!SUPABASE_KEY };

      const probe = await fetch(
        SUPABASE_URL + "/rest/v1/payer_verifications?select=id&limit=1",
        { headers: sbHeaders() }
      );
      if (probe.ok) {
        checks.table = { ok: true, message: "payer_verifications table is readable." };
      } else {
        checks.table = { ok: false, message: explainSupabaseError(probe.status, await probe.text()) };
      }

      const logProbe = await fetch(
        SUPABASE_URL + "/rest/v1/payer_verification_log?select=id&limit=1",
        { headers: sbHeaders() }
      );
      checks.audit_log = logProbe.ok
        ? { ok: true, message: "payer_verification_log table is readable." }
        : { ok: false, message: "Audit log table not found (optional — statuses still save without it)." };

      const healthy = checks.table.ok;
      return res.status(healthy ? 200 : 500).json({ healthy, checks });
    }

    // ── GET: fetch verifications (or audit trail) for an NPI ────────────────
    if (req.method === "GET") {
      const npi = String(req.query.npi || "").trim();
      if (!/^\d{10}$/.test(npi)) {
        return res.status(400).json({ error: "Valid 10-digit NPI required", verifications: [] });
      }

      if (req.query.history) {
        const hUrl = SUPABASE_URL + "/rest/v1/payer_verification_log?npi=eq." +
          encodeURIComponent(npi) + "&select=*&order=changed_at.desc&limit=200";
        const hUp = await fetch(hUrl, { headers: sbHeaders() });
        if (!hUp.ok) {
          return res.status(hUp.status).json({
            error: explainSupabaseError(hUp.status, await hUp.text()),
            history: []
          });
        }
        return res.status(200).json({ history: await hUp.json() });
      }

      const url = SUPABASE_URL + "/rest/v1/payer_verifications?npi=eq." + encodeURIComponent(npi) + "&select=*";
      const upstream = await fetch(url, { headers: sbHeaders() });
      if (!upstream.ok) {
        return res.status(upstream.status).json({
          error: explainSupabaseError(upstream.status, await upstream.text()),
          verifications: []
        });
      }
      const data = await upstream.json();
      return res.status(200).json({ verifications: data });
    }

    // ── POST: upsert a verification ─────────────────────────────────────────
    if (req.method === "POST") {
      const body = req.body || {};
      const npi = String(body.npi || "").trim();
      const payer_code = String(body.payer_code || "").trim().toLowerCase().slice(0, 30);
      const status = String(body.status || "").trim().toLowerCase();
      const notes = String(body.notes || "").trim().slice(0, 500);
      const verified_by = String(body.verified_by || "team").trim().slice(0, 50);

      if (!/^\d{10}$/.test(npi)) {
        return res.status(400).json({ error: "Valid 10-digit NPI required" });
      }
      if (!payer_code) {
        return res.status(400).json({ error: "payer_code required" });
      }
      if (!VALID_STATUSES.has(status)) {
        return res.status(400).json({ error: "Invalid status: must be contracted, not_contracted, pending, or unchecked" });
      }

      const url = SUPABASE_URL + "/rest/v1/payer_verifications?on_conflict=npi,payer_code";
      const upstream = await fetch(url, {
        method: "POST",
        headers: sbHeaders({ "Prefer": "resolution=merge-duplicates,return=representation" }),
        body: JSON.stringify({
          npi: npi,
          payer_code: payer_code,
          status: status,
          notes: notes || null,
          verified_by: verified_by,
          verified_at: new Date().toISOString()
        })
      });

      if (!upstream.ok) {
        return res.status(upstream.status).json({
          error: explainSupabaseError(upstream.status, await upstream.text())
        });
      }
      const data = await upstream.json();
      return res.status(200).json({ verification: Array.isArray(data) ? data[0] : data });
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    return res.status(500).json({ error: (err && err.message) || "Server error" });
  }
}
