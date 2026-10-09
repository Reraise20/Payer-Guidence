// api/denials.js
// Shared Denial Log — append-only, team-wide, Supabase-backed.
// Replaces the per-browser localStorage denial array.
//
//   GET    /api/denials?limit=500              → { denials: [...] }
//   GET    /api/denials?summary=1&payer=X[&code=Y][&days=90]
//                                              → { summary: [...] }  recurrence + win rate
//   POST   /api/denials                        → append one denial row
//   PATCH  /api/denials                        → set outcome on one row  { id, outcome }
//   DELETE /api/denials?id=<uuid>              → remove one row
//   DELETE /api/denials?all=1                  → clear the whole log (confirm client-side)
//
// Env: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const TABLE = "denial_log";
const VALID_OUTCOMES = new Set(["", "won", "lost", "pending"]);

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
  const q = req.query || {};

  try {
    // ── RECURRENCE SUMMARY (server-side aggregation) ────────────────────────
    // Calls the denial_recurrence() SQL function. This is what feeds the
    // fishbone "this has hit N times in D days, X of Y appeals won" context.
    if (req.method === "GET" && (q.summary === "1" || q.summary === "true")) {
      const payer = q.payer || "";
      if (!payer) return res.status(400).json({ error: "payer is required for summary" });

      const days = Math.min(Math.max(parseInt(q.days, 10) || 90, 1), 730);
      const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/denial_recurrence`, {
        method: "POST",
        headers: sbHeaders(),
        body: JSON.stringify({
          p_payer: payer,
          p_code:  q.code ? String(q.code) : null,
          p_days:  days
        })
      });
      if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const rows = await r.json();

      const summary = (rows || []).map(x => {
        const decided = Number(x.decided || 0);
        const won     = Number(x.won || 0);
        return {
          payer:      x.payer,
          code:       x.code,
          hits:       Number(x.hits || 0),
          first_seen: x.first_seen,
          last_seen:  x.last_seen,
          decided,
          won,
          win_rate:   decided > 0 ? Math.round((won / decided) * 100) : null
        };
      });

      log("info", "Denial summary", { payer, code: q.code || "all", days, rows: summary.length });
      return res.status(200).json({ summary, window_days: days });
    }

    // ── READ RECENT ─────────────────────────────────────────────────────────
    if (req.method === "GET") {
      const limit = Math.min(Math.max(parseInt(q.limit, 10) || 500, 1), 2000);
      let url = `${base}?select=*&order=logged_at.desc&limit=${limit}`;
      if (q.payer) url += `&payer=eq.${encodeURIComponent(q.payer)}`;

      const r = await fetch(url, { headers: sbHeaders() });
      if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const rows = await r.json();

      // Keep the client-side shape the existing UI reads (e.date is display-only)
      const denials = (rows || []).map(x => ({
        id:      x.id,
        payer:   x.payer,
        code:    x.code,
        cpt:     x.cpt || "",
        outcome: x.outcome || "",
        notes:   x.notes || "",
        by:      x.logged_by || "",
        date:    x.logged_at ? new Date(x.logged_at).toLocaleDateString() : "",
        logged_at: x.logged_at
      }));

      log("info", "Denial log read", { rows: denials.length });
      return res.status(200).json({ denials, count: denials.length });
    }

    // ── APPEND ONE ──────────────────────────────────────────────────────────
    if (req.method === "POST") {
      const { payer, code, cpt, outcome, notes, logged_by } = req.body || {};
      if (!payer || !code) return res.status(400).json({ error: "payer and code are required" });
      if (outcome && !VALID_OUTCOMES.has(String(outcome))) {
        return res.status(400).json({ error: "invalid outcome" });
      }

      const row = {
        payer:     String(payer).trim().slice(0, 120),
        code:      String(code).trim().toUpperCase().slice(0, 20),
        cpt:       clip(cpt, 100),
        outcome:   clip(outcome, 20) || "",
        notes:     clip(notes, 1000),
        logged_by: clip(logged_by, 40) || "team"
      };

      const r = await fetch(base, {
        method: "POST",
        headers: sbHeaders({ "Prefer": "return=representation" }),
        body: JSON.stringify(row)
      });
      if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const saved = await r.json();
      const entry = (saved && saved[0]) || row;

      log("info", "Denial logged", { payer: row.payer, code: row.code, by: row.logged_by });
      return res.status(200).json({
        ok: true,
        denial: {
          id:      entry.id,
          payer:   entry.payer,
          code:    entry.code,
          cpt:     entry.cpt || "",
          outcome: entry.outcome || "",
          notes:   entry.notes || "",
          by:      entry.logged_by || "",
          date:    entry.logged_at ? new Date(entry.logged_at).toLocaleDateString() : new Date().toLocaleDateString(),
          logged_at: entry.logged_at
        }
      });
    }

    // ── SET OUTCOME ─────────────────────────────────────────────────────────
    // Recording won/lost is what makes getDenialWinRate() meaningful.
    if (req.method === "PATCH") {
      const { id, outcome, notes } = req.body || {};
      if (!id) return res.status(400).json({ error: "id is required" });
      if (outcome !== undefined && !VALID_OUTCOMES.has(String(outcome))) {
        return res.status(400).json({ error: "invalid outcome" });
      }

      const patch = {};
      if (outcome !== undefined) patch.outcome = String(outcome);
      if (notes !== undefined)   patch.notes = clip(notes, 1000);
      if (!Object.keys(patch).length) return res.status(400).json({ error: "nothing to update" });

      const r = await fetch(`${base}?id=eq.${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: sbHeaders({ "Prefer": "return=representation" }),
        body: JSON.stringify(patch)
      });
      if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const updated = await r.json();

      log("info", "Denial outcome set", { id, outcome });
      return res.status(200).json({ ok: true, denial: (updated && updated[0]) || null });
    }

    // ── DELETE ──────────────────────────────────────────────────────────────
    if (req.method === "DELETE") {
      if (q.all === "1" || q.all === "true") {
        // PostgREST refuses an unfiltered DELETE, so match every row explicitly
        const r = await fetch(`${base}?id=not.is.null`, { method: "DELETE", headers: sbHeaders() });
        if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
        log("warn", "Denial log cleared");
        return res.status(200).json({ ok: true, cleared: true });
      }

      if (!q.id) return res.status(400).json({ error: "id or all=1 is required" });
      const r = await fetch(`${base}?id=eq.${encodeURIComponent(q.id)}`, {
        method: "DELETE",
        headers: sbHeaders()
      });
      if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);

      log("info", "Denial deleted", { id: q.id });
      return res.status(200).json({ ok: true, deleted: q.id });
    }

    return res.status(405).json({ error: "Method not allowed" });

  } catch (err) {
    log("error", "Denials handler failed", { method: req.method, error: err.message });
    return res.status(503).json({ error: "Denial log temporarily unavailable.", retryable: true });
  }
};
