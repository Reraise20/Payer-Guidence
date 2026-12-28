// api/deadlines.js — Team-shared enrollment deadlines (Supabase).
//
// GET    /api/deadlines             → { deadlines:[...], terminations:[...], warning? }
// GET    /api/deadlines?npi=...     → same, for one provider
// POST   /api/deadlines             → upsert { npi, kind, payer_code?, due_date, provider_name?, updated_by? }
// DELETE /api/deadlines?id=<uuid>   → remove one deadline
//
// Terminations are not stored here: they are the term_date values already on
// payer_verifications, for statuses that are still contracted or pending.
//
// Env: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY, optional PAYERIQ_TEAM_TOKEN
// (same x-team-token header as /api/payer-verify).

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const TEAM_TOKEN   = process.env.PAYERIQ_TEAM_TOKEN || "";

const KINDS = new Set(["medicare_reval", "recred", "caqh"]);
const COLS  = "id,npi,kind,payer_code,due_date,provider_name,updated_by,updated_at";
const TERM_COLS = "npi,payer_code,tin,plan_type,status,term_date,provider_name";
const LIMIT = 5000;

async function sb(path, opts = {}) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/" + path, {
    method: opts.method || "GET",
    headers: Object.assign({
      "apikey": SUPABASE_KEY,
      "Authorization": "Bearer " + SUPABASE_KEY,
      "Content-Type": "application/json"
    }, opts.headers || {}),
    body: opts.body
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) {}
  if (r.ok) return { ok: true, data };
  const code = (data && data.code) || "";
  const missing = code === "42P01" || code === "PGRST205";
  return {
    ok: false,
    error: missing && path.startsWith("provider_deadlines")
      ? "The deadlines table does not exist yet. Run supabase_provider_deadlines.sql in the Supabase SQL editor, then try again."
      : "Supabase (" + r.status + (code ? " / " + code : "") + "): " + String((data && data.message) || text).slice(0, 300)
  };
}

function isRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    return res.status(500).json({ error: "Supabase not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Vercel env vars." });
  }
  if (TEAM_TOKEN && req.headers["x-team-token"] !== TEAM_TOKEN) {
    return res.status(401).json({ error: "Team access token required or incorrect.", code: "AUTH" });
  }

  try {
    if (req.method === "GET") {
      const npi = String(req.query.npi || "").trim();
      if (npi && !/^\d{10}$/.test(npi)) return res.status(400).json({ error: "Valid 10-digit NPI required" });
      const who = npi ? "&npi=eq." + npi : "";
      const [d, t] = await Promise.all([
        sb("provider_deadlines?select=" + COLS + who + "&order=due_date.asc&limit=" + LIMIT),
        sb("payer_verifications?select=" + TERM_COLS + who +
           "&term_date=not.is.null&status=in.(contracted,pending)&order=term_date.asc&limit=" + LIMIT)
      ]);
      // One half failing must not hide the other, but it must be reported.
      const warning = [d, t].filter(x => !x.ok).map(x => x.error).join(" ");
      return res.status(200).json({
        deadlines: d.ok ? d.data || [] : [],
        terminations: t.ok ? t.data || [] : [],
        ...(warning ? { warning } : {})
      });
    }

    if (req.method === "POST") {
      const b = req.body || {};
      const npi  = String(b.npi || "").trim();
      const kind = String(b.kind || "").trim();
      const payer_code = kind === "recred" ? String(b.payer_code || "").trim().toLowerCase().slice(0, 30) : "";
      const due_date = String(b.due_date || "").trim();

      if (!/^\d{10}$/.test(npi)) return res.status(400).json({ error: "Valid 10-digit NPI required" });
      if (!KINDS.has(kind))      return res.status(400).json({ error: "Unknown deadline type" });
      if (kind === "recred" && !payer_code) return res.status(400).json({ error: "Choose a payer for recredentialing" });
      if (!isRealDate(due_date)) return res.status(400).json({ error: "A valid due date is required" });

      const r = await sb("provider_deadlines?on_conflict=npi,kind,payer_code", {
        method: "POST",
        headers: { "Prefer": "resolution=merge-duplicates,return=representation" },
        body: JSON.stringify({
          npi, kind, payer_code, due_date,
          provider_name: String(b.provider_name || "").trim().slice(0, 120) || null,
          updated_by: String(b.updated_by || "team").trim().slice(0, 50),
          updated_at: new Date().toISOString()
        })
      });
      if (!r.ok) return res.status(502).json({ error: r.error });
      return res.status(200).json({ deadline: Array.isArray(r.data) ? r.data[0] : r.data });
    }

    if (req.method === "DELETE") {
      const id = String(req.query.id || "");
      if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: "id is required" });
      const r = await sb("provider_deadlines?id=eq." + id, { method: "DELETE" });
      if (!r.ok) return res.status(502).json({ error: r.error });
      return res.status(200).json({ ok: true });
    }

    res.setHeader("Allow", "GET, POST, DELETE");
    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    return res.status(500).json({ error: (err && err.message) || "Server error" });
  }
}
