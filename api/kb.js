// api/kb.js
// Shared Payer Knowledge Base — team-wide, Supabase-backed.
// Replaces the per-browser localStorage KB.
//
//   GET    /api/kb                → { kb: { "Aetna": {...}, ... } }
//   POST   /api/kb                → upsert one payer entry
//   DELETE /api/kb?payer=Aetna    → delete one payer entry
//
// Env: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
// (match whatever names /api/payer-verify.js already uses)

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const TABLE = "payer_kb";

function log(level, msg, data = {}) {
  const entry = { level, ts: new Date().toISOString(), msg, ...data };
  level === "error" ? console.error(JSON.stringify(entry)) : console.log(JSON.stringify(entry));
}

function sbHeaders(extra = {}) {
  return {
    "Content-Type": "application/json",
    "apikey": SUPABASE_KEY,
    "Authorization": `Bearer ${SUPABASE_KEY}`,
    ...extra
  };
}

// Trim free-text fields so one bad paste can't bloat the table
function clip(v, max) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (!s) return null;
  return s.slice(0, max);
}

module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");

  if (!SUPABASE_URL || !SUPABASE_KEY) {
    log("error", "Supabase env missing");
    return res.status(500).json({ error: "Storage not configured" });
  }

  const base = `${SUPABASE_URL}/rest/v1/${TABLE}`;

  try {
    // ── READ ALL ────────────────────────────────────────────────────────────
    if (req.method === "GET") {
      const r = await fetch(`${base}?select=*`, { headers: sbHeaders() });
      if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const rows = await r.json();

      // Shape back into the { payerName: {...} } map the client already expects,
      // so buildKBContext() and formKB() need no changes.
      const kb = {};
      (rows || []).forEach(row => {
        kb[row.payer] = {
          timely:    row.timely    || "",
          portal:    row.portal    || "",
          auth_cpts: row.auth_cpts || "",
          patterns:  row.patterns  || "",
          notes:     row.notes     || "",
          updated:   row.updated_at ? String(row.updated_at).slice(0, 10) : "",
          updated_by: row.updated_by || ""
        };
      });

      log("info", "KB read", { payers: Object.keys(kb).length });
      return res.status(200).json({ kb, count: Object.keys(kb).length });
    }

    // ── UPSERT ONE ──────────────────────────────────────────────────────────
    if (req.method === "POST") {
      const { payer, timely, portal, auth_cpts, patterns, notes, updated_by } = req.body || {};
      if (!payer || !String(payer).trim()) {
        return res.status(400).json({ error: "payer is required" });
      }

      const row = {
        payer:      String(payer).trim().slice(0, 120),
        timely:     clip(timely, 300),
        portal:     clip(portal, 1000),
        auth_cpts:  clip(auth_cpts, 500),
        patterns:   clip(patterns, 2000),
        notes:      clip(notes, 2000),
        updated_by: clip(updated_by, 40) || "team",
        updated_at: new Date().toISOString()
      };

      // merge-duplicates = upsert on the payer primary key
      const r = await fetch(base, {
        method: "POST",
        headers: sbHeaders({ "Prefer": "resolution=merge-duplicates,return=representation" }),
        body: JSON.stringify(row)
      });
      if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const saved = await r.json();

      log("info", "KB upsert", { payer: row.payer, by: row.updated_by });
      return res.status(200).json({ ok: true, entry: (saved && saved[0]) || row });
    }

    // ── DELETE ONE ──────────────────────────────────────────────────────────
    if (req.method === "DELETE") {
      const payer = (req.query && req.query.payer) || "";
      if (!payer) return res.status(400).json({ error: "payer query param is required" });

      const r = await fetch(`${base}?payer=eq.${encodeURIComponent(payer)}`, {
        method: "DELETE",
        headers: sbHeaders()
      });
      if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);

      log("info", "KB delete", { payer });
      return res.status(200).json({ ok: true, deleted: payer });
    }

    return res.status(405).json({ error: "Method not allowed" });

  } catch (err) {
    log("error", "KB handler failed", { method: req.method, error: err.message });
    return res.status(503).json({ error: "Knowledge base temporarily unavailable.", retryable: true });
  }
};
