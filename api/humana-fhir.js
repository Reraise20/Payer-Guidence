// api/humana-fhir.js — Humana FHIR Plan-Net provider directory lookup
// Humana publishes a public unauthenticated FHIR PractitionerRole API per
// CMS Patient Access Final Rule. Returns network/role data we can use as
// authoritative "contracted with Humana" verification.
//
// GET /api/humana-fhir?npi=1234567890
// →   { contracted:bool, role_count:int, networks:[], verified_at:ISO, error? }

const FHIR_BASE = "https://fhir.humana.com/api";
const TIMEOUT_MS = 10000;

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ contracted: false, networks: [], error: "Method not allowed" });
  }

  const npi = String(req.query.npi || "").trim();
  if (!/^\d{10}$/.test(npi)) {
    return res.status(400).json({ contracted: false, networks: [], error: "Valid 10-digit NPI required" });
  }

  try {
    // FHIR PractitionerRole search by practitioner identifier (NPI)
    const url = FHIR_BASE + "/PractitionerRole?practitioner.identifier=" + encodeURIComponent(npi) + "&_count=20";

    const ctl = new AbortController();
    const timer = setTimeout(function () { ctl.abort(); }, TIMEOUT_MS);

    let upstream;
    try {
      upstream = await fetch(url, {
        headers: {
          "Accept": "application/fhir+json",
          "User-Agent": "PayerIQ-Pro-Enrollment-Check/1.0"
        },
        signal: ctl.signal
      });
    } finally {
      clearTimeout(timer);
    }

    if (!upstream.ok) {
      return res.status(200).json({
        contracted: false,
        networks: [],
        role_count: 0,
        error: "Humana FHIR returned " + upstream.status,
        verified_at: new Date().toISOString()
      });
    }

    const bundle = await upstream.json();
    const entries = (bundle && Array.isArray(bundle.entry)) ? bundle.entry : [];

    // Walk PractitionerRole resources and extract network-reference extensions
    // per Da Vinci PDex Plan-Net IG
    const NETWORK_EXT = "http://hl7.org/fhir/us/davinci-pdex-plan-net/StructureDefinition/network-reference";
    const networksSeen = new Set();
    const networks = [];

    for (let i = 0; i < entries.length; i++) {
      const resource = entries[i].resource || {};
      const extensions = Array.isArray(resource.extension) ? resource.extension : [];
      for (let j = 0; j < extensions.length; j++) {
        const ext = extensions[j];
        if (ext && ext.url === NETWORK_EXT && ext.valueReference) {
          const display = ext.valueReference.display || ext.valueReference.reference || "";
          if (display && !networksSeen.has(display)) {
            networksSeen.add(display);
            networks.push({
              ref: ext.valueReference.reference || "",
              display: display
            });
          }
        }
      }
    }

    // Cache successful responses at the edge for 24h
    res.setHeader("Cache-Control", "public, s-maxage=86400, stale-while-revalidate=604800");

    return res.status(200).json({
      contracted: entries.length > 0,
      role_count: entries.length,
      networks: networks.slice(0, 10),
      verified_at: new Date().toISOString()
    });
  } catch (err) {
    const msg = (err && err.name === "AbortError")
      ? "Humana FHIR timeout (>10s)"
      : (err && err.message) || "Lookup failed";
    return res.status(200).json({
      contracted: false,
      networks: [],
      role_count: 0,
      error: msg,
      verified_at: new Date().toISOString()
    });
  }
}
