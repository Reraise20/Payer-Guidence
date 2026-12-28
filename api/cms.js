// api/cms.js — Server-side proxy for CMS public enrollment datasets.
// Browser calls to data.cms.gov were failing, so the app asks this function.
//
// GET /api/cms?dataset=order_refer|opt_out|revalidation&npi=1234567890
//   200 → array of rows for that NPI ([] = CMS has none)
//   502 → { error } when CMS could not be read (never reported as "not found")

const DATASETS = {
  order_refer:  { id: "c99b5865-1119-4436-bb80-c5af2773ea1f", col: "NPI" },
  opt_out:      { id: "9887a515-7552-4693-bf58-735c77af46d7", col: "NPI" },
  revalidation: { id: "3746498e-874d-45d8-9c69-68603cafea60", col: "National Provider Identifier" }
};
const TIMEOUT_MS = 9000;

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }
  const key = String(req.query.dataset || "");
  const ds  = Object.prototype.hasOwnProperty.call(DATASETS, key) ? DATASETS[key] : null;
  const npi = String(req.query.npi || "").trim();
  if (!ds) return res.status(400).json({ error: "Unknown dataset" });
  if (!/^\d{10}$/.test(npi)) return res.status(400).json({ error: "Valid 10-digit NPI required" });

  const url = "https://data.cms.gov/data-api/v1/dataset/" + ds.id + "/data?" +
              new URLSearchParams({ ["filter[" + ds.col + "]"]: npi, size: "100" });
  try {
    const r = await fetch(url, { headers: { "Accept": "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) return res.status(502).json({ error: "CMS returned " + r.status });
    const rows = await r.json();
    if (!Array.isArray(rows)) return res.status(502).json({ error: "Unexpected response from CMS" });

    // CMS can ignore a filter it does not recognise and return other providers.
    // Trust only rows carrying this NPI, and treat a wholly foreign page as a failure.
    const mine = rows.filter(row => row && Object.values(row).some(v => String(v).trim() === npi));
    if (rows.length && !mine.length) return res.status(502).json({ error: "CMS did not filter by NPI" });

    res.setHeader("Cache-Control", "public, s-maxage=3600");
    return res.status(200).json(mine);
  } catch (err) {
    const timedOut = err && (err.name === "TimeoutError" || err.name === "AbortError");
    return res.status(502).json({ error: timedOut ? "CMS timed out" : "Could not reach CMS: " + ((err && err.message) || "unknown error") });
  }
}
