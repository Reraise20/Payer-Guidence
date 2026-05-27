// api/payer-verify.js — Persistent payer enrollment verification history
// shared across the team via Supabase. Reads SUPABASE_URL and
// SUPABASE_SERVICE_ROLE_KEY from Vercel environment variables.
//
// GET  /api/payer-verify?npi=1234567890       → list verifications for an NPI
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

export default async function handler(req, res) {
  if (!SUPABASE_URL || !SUPABASE_KEY) return envErr(res);

  try {
    // ── GET: fetch all verifications for an NPI ─────────────────────────────
    if (req.method === "GET") {
      const npi = String(req.query.npi || "").trim();
      if (!/^\d{10}$/.test(npi)) {
        return res.status(400).json({ error: "Valid 10-digit NPI required", verifications: [] });
      }
      const url = SUPABASE_URL + "/rest/v1/payer_verifications?npi=eq." + encodeURIComponent(npi) + "&select=*";
      const upstream = await fetch(url, { headers: sbHeaders() });
      if (!upstream.ok) {
        const txt = await upstream.text();
        return res.status(upstream.status).json({ error: "Supabase: " + txt, verifications: [] });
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
        const txt = await upstream.text();
        return res.status(upstream.status).json({ error: "Supabase: " + txt });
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
