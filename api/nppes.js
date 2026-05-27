// api/nppes.js — Proxies NPPES NPI Registry queries to bypass browser CORS.
// CMS's npiregistry.cms.hhs.gov does not reliably return CORS headers for
// browser requests; fetching from a Vercel serverless function avoids the
// issue entirely since the browser only talks to same-origin /api/nppes.
//
// Usage examples:
//   /api/nppes?number=1841499100
//   /api/nppes?first_name=Brian*&last_name=SO*&state=TX&limit=10
//   /api/nppes?organization_name=GI%20Associates*&state=TX&limit=10

const NPPES_BASE = "https://npiregistry.cms.hhs.gov/api/";

// Whitelist of safe NPPES parameters per the official API spec
const ALLOWED_PARAMS = [
  "number", "version", "first_name", "last_name", "organization_name",
  "state", "city", "postal_code", "enumeration_type", "taxonomy_description",
  "name_purpose", "address_purpose", "country_code", "limit", "skip",
  "use_first_name_alias", "pretty"
];

// Empty result shape returned on errors so the frontend has a consistent response
function emptyResult(error, status) {
  return {
    error: error || null,
    result_count: 0,
    results: [],
    upstream_status: status || null
  };
}

export default async function handler(req, res) {
  // Only GET supported
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json(emptyResult("Method not allowed", 405));
  }

  try {
    // Build query string from whitelisted params
    const params = new URLSearchParams();
    for (const key of ALLOWED_PARAMS) {
      const val = req.query[key];
      if (val && typeof val === "string" && val.length > 0 && val.length < 300) {
        params.append(key, val);
      }
    }
    // Default version if caller didn't supply one
    if (!params.has("version")) params.append("version", "2.1");

    const url = NPPES_BASE + "?" + params.toString();

    // Fetch with a hard 10s timeout to avoid Vercel function timeout
    const ctl = new AbortController();
    const timer = setTimeout(function () { ctl.abort(); }, 10000);

    let upstream;
    try {
      upstream = await fetch(url, {
        method: "GET",
        headers: {
          "Accept": "application/json",
          "User-Agent": "PayerIQ-Pro-Enrollment-Check/1.0"
        },
        signal: ctl.signal
      });
    } finally {
      clearTimeout(timer);
    }

    if (!upstream.ok) {
      return res
        .status(200) // Return 200 so the frontend doesn't catch as an error; frontend reads result_count
        .json(emptyResult("NPPES upstream returned " + upstream.status, upstream.status));
    }

    const data = await upstream.json();

    // Cache successful results at Vercel's edge for 5 min to reduce NPPES load
    // and improve latency for repeated queries (e.g., team checking same provider)
    res.setHeader("Cache-Control", "public, s-maxage=300, stale-while-revalidate=600");

    // Normalize shape: NPPES sometimes returns Errors array on bad params
    if (data && data.Errors && !data.results) {
      return res.status(200).json(emptyResult(
        "NPPES validation: " + data.Errors.map(function (e) { return e.description; }).join("; "),
        400
      ));
    }

    return res.status(200).json(data);
  } catch (err) {
    const msg = (err && err.name === "AbortError")
      ? "NPPES upstream timeout (>10s)"
      : (err && err.message) || "Proxy error";
    return res.status(200).json(emptyResult(msg, 500));
  }
}
