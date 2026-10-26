// api/payer-verify.js — Team-shared payer verification store (Supabase).
// Reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from Vercel env vars.
// Optional: PAYERIQ_TEAM_TOKEN — when set, every request except ?selftest
// must send header  x-team-token: <same value>.
//
// A verification is unique per  npi + payer_code + tin + plan_type.
// tin '' = "any TIN / not specified", plan_type '' = "all plans / not specified".
//
// GET  /api/payer-verify?npi=1234567890            → verifications for an NPI
// GET  /api/payer-verify?npi=...&history=1         → audit trail for that NPI
// GET  /api/payer-verify?matrix=1[&tin=][&plan_type=]  → all rows, for the matrix
// GET  /api/payer-verify?selftest=1                → diagnose config / schema
// POST /api/payer-verify  body: { npi, payer_code, status, tin?, plan_type?,
//        location?, effective_date?, term_date?, ref_number?, source?,
//        provider_name?, notes?, verified_by? }

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const TEAM_TOKEN   = process.env.PAYERIQ_TEAM_TOKEN || "";

const VALID_STATUSES = new Set(["contracted", "not_contracted", "pending", "unchecked"]);
const VALID_PLANS    = new Set(["", "commercial", "medicare_adv", "medicare_ffs", "medicaid", "exchange", "other"]);
const VALID_SOURCES  = new Set(["manual", "fhir", "call", "portal", "import"]);
const MATRIX_LIMIT   = 5000;

const SELECT_COLS = "id,npi,payer_code,tin,plan_type,status,location,effective_date,term_date," +
                    "ref_number,source,provider_name,notes,verified_by,verified_at";

function sbHeaders(extra) {
  return Object.assign({
    "apikey": SUPABASE_KEY,
    "Authorization": "Bearer " + SUPABASE_KEY,
    "Content-Type": "application/json"
  }, extra || {});
}

function explainSupabaseError(status, rawText) {
  let detail = rawText, code = "";
  try { const j = JSON.parse(rawText); detail = j.message || j.error || rawText; code = j.code || ""; } catch (e) {}
  const d = String(detail || "");

  if (code === "42P01" || (/does not exist/i.test(d) && /relation/i.test(d))) {
    return "The payer_verifications table does not exist in Supabase. Run supabase_payer_verifications.sql in the Supabase SQL editor, then try again.";
  }
  if (code === "42703" || (/column/i.test(d) && /does not exist/i.test(d))) {
    return "The payer_verifications table is missing the new matrix columns (tin, plan_type, etc.). Re-run supabase_payer_verifications.sql — it upgrades the existing table in place without losing data.";
  }
  if (code === "42P10" || /no unique or exclusion constraint/i.test(d)) {
    return "The unique index on (npi, payer_code, tin, plan_type) is missing, so saves cannot run. Re-run supabase_payer_verifications.sql.";
  }
  if (code === "23514" || /check constraint/i.test(d)) {
    return "Supabase rejected a value (check constraint): " + d.slice(0, 200);
  }
  if (status === 401 || /JWT|api key/i.test(d)) {
    return "Supabase rejected the credentials. Check SUPABASE_SERVICE_ROLE_KEY in Vercel (it must be the service role key, not the anon key).";
  }
  return "Supabase (" + status + (code ? " / " + code : "") + "): " + d.slice(0, 300);
}

function cleanDate(v) {
  const s = String(v || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

async function sbGet(path) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/" + path, { headers: sbHeaders() });
  const text = await r.text();
  if (!r.ok) return { ok: false, status: r.status, error: explainSupabaseError(r.status, text) };
  try { return { ok: true, data: JSON.parse(text) }; }
  catch (e) { return { ok: false, status: 502, error: "Unreadable response from Supabase." }; }
}

export default async function handler(req, res) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(500).json({
      error: "Supabase not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Vercel env vars.",
      verifications: []
    });
  }

  try {
    // ── Self-test (no token needed — reveals nothing but health) ────────────
    if (req.method === "GET" && req.query.selftest) {
      const checks = { env: { supabase_url: true, service_role_key: true, team_token_enabled: !!TEAM_TOKEN } };
      const t = await sbGet("payer_verifications?select=" + SELECT_COLS + "&limit=1");
      checks.table = t.ok
        ? { ok: true, message: "payer_verifications is readable and has all matrix columns." }
        : { ok: false, message: t.error };
      const l = await sbGet("payer_verification_log?select=id,old_status,new_status,tin,plan_type&limit=1");
      checks.audit_log = l.ok
        ? { ok: true, message: "payer_verification_log is readable." }
        : { ok: false, message: "Audit log not ready (statuses still save): " + l.error };
      return res.status(checks.table.ok ? 200 : 500).json({ healthy: checks.table.ok, checks });
    }

    // ── Optional team token ─────────────────────────────────────────────────
    if (TEAM_TOKEN && req.headers["x-team-token"] !== TEAM_TOKEN) {
      return res.status(401).json({ error: "Team access token required or incorrect.", code: "AUTH" });
    }

    // ── GET ─────────────────────────────────────────────────────────────────
    if (req.method === "GET") {
      // Matrix: every row, optionally filtered by TIN / plan type
      if (req.query.matrix) {
        let q = "payer_verifications?select=" + SELECT_COLS + "&order=verified_at.desc&limit=" + MATRIX_LIMIT;
        if (req.query.tin !== undefined && req.query.tin !== "") {
          const tin = String(req.query.tin).replace(/\D/g, "");
          if (tin.length !== 9) return res.status(400).json({ error: "TIN must be 9 digits", verifications: [] });
          q += "&tin=eq." + tin;
        }
        if (req.query.plan_type !== undefined) {
          const plan = String(req.query.plan_type);
          if (!VALID_PLANS.has(plan)) return res.status(400).json({ error: "Unknown plan_type", verifications: [] });
          q += "&plan_type=eq." + encodeURIComponent(plan);
        }
        const r = await sbGet(q);
        if (!r.ok) return res.status(r.status).json({ error: r.error, verifications: [] });
        return res.status(200).json({ verifications: r.data, truncated: r.data.length >= MATRIX_LIMIT });
      }

      const npi = String(req.query.npi || "").trim();
      if (!/^\d{10}$/.test(npi)) {
        return res.status(400).json({ error: "Valid 10-digit NPI required", verifications: [] });
      }

      if (req.query.history) {
        const h = await sbGet("payer_verification_log?npi=eq." + npi + "&select=*&order=changed_at.desc&limit=200");
        if (!h.ok) return res.status(h.status).json({ error: h.error, history: [] });
        return res.status(200).json({ history: h.data });
      }

      const r = await sbGet("payer_verifications?npi=eq." + npi + "&select=" + SELECT_COLS + "&order=verified_at.desc");
      if (!r.ok) return res.status(r.status).json({ error: r.error, verifications: [] });
      return res.status(200).json({ verifications: r.data });
    }

    // ── POST: upsert one verification ───────────────────────────────────────
    if (req.method === "POST") {
      const b = req.body || {};
      const npi        = String(b.npi || "").trim();
      const payer_code = String(b.payer_code || "").trim().toLowerCase().slice(0, 30);
      const status     = String(b.status || "").trim().toLowerCase();
      const tin        = String(b.tin || "").replace(/\D/g, "");
      const plan_type  = String(b.plan_type || "").trim().toLowerCase();
      const source     = String(b.source || "manual").trim().toLowerCase();

      if (!/^\d{10}$/.test(npi))       return res.status(400).json({ error: "Valid 10-digit NPI required" });
      if (!payer_code)                 return res.status(400).json({ error: "payer_code required" });
      if (!VALID_STATUSES.has(status)) return res.status(400).json({ error: "Invalid status: must be contracted, not_contracted, pending, or unchecked" });
      if (tin && tin.length !== 9)     return res.status(400).json({ error: "TIN must be exactly 9 digits, or blank" });
      if (!VALID_PLANS.has(plan_type)) return res.status(400).json({ error: "Unknown plan_type" });
      if (!VALID_SOURCES.has(source))  return res.status(400).json({ error: "Unknown source" });

      const row = {
        npi, payer_code, status, tin, plan_type, source,
        location:       String(b.location || "").trim().slice(0, 80) || null,
        effective_date: cleanDate(b.effective_date),
        term_date:      cleanDate(b.term_date),
        ref_number:     String(b.ref_number || "").trim().slice(0, 60) || null,
        provider_name:  String(b.provider_name || "").trim().slice(0, 120) || null,
        notes:          String(b.notes || "").trim().slice(0, 500) || null,
        verified_by:    String(b.verified_by || "team").trim().slice(0, 50),
        verified_at:    new Date().toISOString()
      };

      const upstream = await fetch(
        SUPABASE_URL + "/rest/v1/payer_verifications?on_conflict=npi,payer_code,tin,plan_type",
        {
          method: "POST",
          headers: sbHeaders({ "Prefer": "resolution=merge-duplicates,return=representation" }),
          body: JSON.stringify(row)
        }
      );
      const text = await upstream.text();
      if (!upstream.ok) {
        return res.status(upstream.status).json({ error: explainSupabaseError(upstream.status, text) });
      }
      let data = null;
      try { data = JSON.parse(text); } catch (e) {}
      return res.status(200).json({ verification: Array.isArray(data) ? data[0] : data });
    }

    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    return res.status(500).json({ error: (err && err.message) || "Server error" });
  }
}
