// chat.js v5
// STRICT GROUNDING + INLINE CITATIONS
// - Grounded modules: if Gemini returns no sources → retryable error (no hallucination shown)
// - Sources passed as [{uri, title}] with numbered titles
// - Gemini instructed to insert [1][2] inline in the response text
// - Analytical modules: no search, but strict "do not fabricate" prompt
// - Claude: manual backup ONLY (useBackup: true)

const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent`;
const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";
const CACHE_TTL_MS = 60 * 60 * 1000;

// Modules that work purely on user-supplied text — no web search needed
// NOTE: "fishbone" intentionally excluded — it needs live grounding for
// payer policies, NCCI edits, and denial code lookups to be accurate.
const ANALYTICAL_MODULES = new Set([
  "arnotes", "eob", "aging", "patterns", "secondary", "kb",
  "phone", "docs", "letters", "gi", "modifier"
]);

// ─── Logger ───────────────────────────────────────────────────────────────────
function log(level, msg, data = {}) {
  const entry = { level, ts: new Date().toISOString(), msg, ...data };
  level === "error" ? console.error(JSON.stringify(entry)) : console.log(JSON.stringify(entry));
}
const logger = {
  info:  (msg, d) => log("info",  msg, d),
  warn:  (msg, d) => log("warn",  msg, d),
  error: (msg, d) => log("error", msg, d),
  timer: (label) => { const t0 = Date.now(); return { end: (x={}) => log("info", label, { ms: Date.now()-t0, ...x }) }; }
};

// ─── Cache ────────────────────────────────────────────────────────────────────
const responseCache = new Map();
function getCacheKey(system, messages, mod) {
  const last = (messages||[]).filter(m=>m.role==="user").slice(-1)[0]?.content || "";
  return `${(mod||"").toLowerCase()}||${(system||"").slice(0,80)}||${last}`.toLowerCase().trim();
}
function getCached(key) {
  const e = responseCache.get(key);
  if (!e) return null;
  if (Date.now() - e.cachedAt > CACHE_TTL_MS) { responseCache.delete(key); return null; }
  return e;
}
function setCache(key, value) {
  if (responseCache.size >= 200) responseCache.delete(responseCache.keys().next().value);
  responseCache.set(key, { ...value, cachedAt: Date.now() });
}

// ─── Strict system rules ──────────────────────────────────────────────────────
// For GROUNDED modules — Gemini must cite inline and never guess
const GROUNDED_RULES = `
STRICT ACCURACY AND CITATION RULES — YOU MUST FOLLOW THESE:
1. Every factual claim (timely filing limit, payer ID, phone number, portal URL, policy detail, deadline) MUST end with a citation marker [1], [2], [3] etc referencing a web search result you actually retrieved.
2. If you did not find a specific fact in your search results, write "⚠️ Verify directly with [Payer] — could not confirm from current sources." Do NOT guess or fill in from memory.
3. Never fabricate: phone numbers, payer IDs, portal URLs, authorization codes, timely filing limits, or claim submission deadlines.
4. Your citation numbers must match actual search results. Do not cite [1] if you only found one source.
5. For Medicare/Medicaid: cite CMS.gov. For commercial payers: cite the official payer website or Availity.
6. If your search returned no results for this payer, say so clearly and tell the user to check the payer portal or call provider relations.
`.trim();

// For ANALYTICAL modules — no search, but still strict about not fabricating
const ANALYTICAL_RULES = `
STRICT ACCURACY RULES:
1. You are analyzing or formatting content the user provided. Do not invent facts, codes, or payer policies beyond what the user supplied.
2. If a CPT code, modifier, or diagnosis code is referenced, confirm it is real and commonly used — do not fabricate codes.
3. If you reference a regulatory rule (NCCI, MUE, ACA, CMS), only state it if you are certain it exists. If uncertain, say "Verify this rule on CMS.gov."
4. Never make up phone numbers, payer IDs, or portal URLs.
`.trim();

function buildGroundedSystem(system) {
  return [system||"", GROUNDED_RULES].join("\n\n");
}
function buildAnalyticalSystem(system) {
  return [system||"", ANALYTICAL_RULES].join("\n\n");
}

// Modules that are fact-dependent (so they need live grounding) but must return
// strict JSON rather than prose with inline [1][2] markers.
//
// Without this, GROUNDED_RULES ("end every factual claim with a citation
// marker", "write ⚠️ Verify directly with [Payer]...") fights the fishbone
// prompt's demand for pure JSON. When the citation rules win, Gemini wraps or
// replaces the JSON object with prose and parseFishboneJSON() returns null —
// surfacing to the user as "Could not parse fishbone JSON from AI response."
const JSON_GROUNDED_MODULES = new Set(["fishbone"]);

// Same anti-fabrication posture as GROUNDED_RULES, but citations live INSIDE
// string values and nothing may appear outside the JSON object.
const GROUNDED_JSON_RULES = `
STRICT ACCURACY AND OUTPUT RULES — YOU MUST FOLLOW THESE:

OUTPUT FORMAT (overrides any conflicting instruction):
1. Return ONE valid JSON object and NOTHING else. No markdown code fences, no \`\`\`json, no explanation before it, no commentary after it. Your entire response must begin with { and end with }.
2. Do NOT emit bare citation markers like [1] or [2] as standalone text. If you cite a source, put it INSIDE a string value in parentheses, e.g. "detail": "Payer bundles 45385 with 45378 under NCCI column 1/2 (cms.gov)."
3. Do NOT add extra top-level keys beyond the schema you were given.
4. All strings must be valid JSON: escape internal double quotes, no literal newlines inside a string value.

ACCURACY (applies inside the JSON values):
5. Base payer policies, NCCI edits, timely filing limits and denial-code meanings on what you actually retrieved from search. Do not fill gaps from memory.
6. If you could NOT verify something, say so inside the relevant string value — e.g. "detail": "Could not confirm current policy from live sources; verify at the payer portal before acting." Never invent a specific limit, deadline, phone number, payer ID, portal URL or policy number.
7. Never fabricate CPT, HCPCS, ICD-10, CARC or RARC codes. Only reference codes supplied by the user or confirmed in your search results.
8. For Medicare/Medicaid cite CMS.gov; for commercial payers cite the official payer site or Availity — as an inline domain inside the string, per rule 2.
9. Verified, current, specific content beats generic filler. But accuracy outranks specificity: a flagged uncertainty is correct, a confident guess is not.
`.trim();

function buildGroundedJsonSystem(system) {
  return [system||"", GROUNDED_JSON_RULES].join("\n\n");
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function toGeminiContents(messages) {
  return (messages||[]).map(m => ({
    role: m.role==="assistant" ? "model" : "user",
    parts: [{ text: String(m.content) }]
  }));
}
function extractText(data) {
  return data?.candidates?.[0]?.content?.parts?.map(p=>p.text||"").join("").trim() || "";
}

// Extract sources as [{uri, title, index}] — includes titles from groundingChunks
function extractSources(data) {
  const chunks = data?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
  const seen = new Set();
  const sources = [];
  chunks.forEach((c, i) => {
    const uri = c?.web?.uri;
    const title = c?.web?.title || "";
    if (uri && !seen.has(uri)) {
      seen.add(uri);
      sources.push({ uri, title, index: sources.length + 1 });
    }
  });
  return sources;
}

// ─── Citation validation ──────────────────────────────────────────────────────
function validateCitations(text, sources) {
  if (!text) return false;
  const matches = [...text.matchAll(/\[(\d+)\]/g)];
  if (!matches.length) return true;
  return matches.every(m => {
    const idx = parseInt(m[1], 10);
    return idx > 0 && idx <= sources.length;
  });
}

// ─── Source allowlisting ──────────────────────────────────────────────────────
function filterTrustedSources(sources) {
  const TRUSTED = [
    "cms.gov",
    "cms.hhs.gov",
    "uhcprovider.com",
    "availity.com",
    "aetna.com",
    "cigna.com",
    "anthem.com",
    "bcbs.com",
    // NCCI & Medicare coverage
    "ncci.cms.gov",
    "medicareadvantage.cms.gov",
    "medicaid.gov",
    "federalregister.gov",
    // MAC contractors
    "novitas-solutions.com",
    "nhic.com",
    "cgsmedicare.com",
    "wpsglobalhealth.com",
    "ngsmedicare.com",
    "palmettogba.com",
    "fcso.com",
    "firstcoastoptions.com",
    "mededuc.com",
    "trailblazerhealth.com",
    // LCD / NCD resources
    "localcoveragedeterminations.com",
    "medicarenhic.com",
    "ama-assn.org",
    "codingahead.com"
  ];
  return sources.filter(s => {
    try {
      const host = new URL(s.uri).hostname;
      return TRUSTED.some(t => host.includes(t));
    } catch {
      return false;
    }
  });
}

// ─── PHI redaction ────────────────────────────────────────────────────────────
function redactPHI(text) {
  if (!text) return text;
  return text
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[SSN]")
    .replace(/\b\d{3}[-.\s]\d{3}[-.\s]?\d{4}\b/g, "[PHONE]")  // separator required — bare NPIs won\'t be redacted
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/ig, "[EMAIL]");
}

async function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_,rej) => setTimeout(()=>rej(new Error(`Timeout after ${ms}ms`)), ms))
  ]);
}

// ─── Gemini: no grounding (analytical modules) ────────────────────────────────
async function callGeminiDirect(system, messages, mod) {
  // Fishbone generates 6 HTML bone cards + 3 footer sections — needs extra headroom
  const maxOutputTokens = (mod === "fishbone") ? 5000 : 3000;
  const r = await withTimeout(fetch(GEMINI_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: buildAnalyticalSystem(system) }] },
      contents: toGeminiContents(messages),
      generationConfig: { maxOutputTokens }
    })
  }), 55000);

  const data = await r.json();
  if (!r.ok) throw new Error(`Gemini ${r.status}: ${JSON.stringify(data).slice(0,200)}`);
  const text = extractText(data);
  if (!text) throw new Error("Gemini returned empty response");
  return { text, sources: [], grounded: false };
}

// ─── Gemini: with grounding (fact-dependent modules) ──────────────────────────
// STRICT: if no sources returned, throw so the user gets a retryable error
// — do NOT show unverified text for fact-dependent payer info
async function callGeminiGrounded(system, messages, mod) {
  // Fishbone, appeal, enroll, and rvu all produce large structured output
  const maxOutputTokens = (mod === "fishbone" || mod === "appeal" || mod === "enroll" || mod === "rvu") ? 5000 : 3000;

  // Grounded + JSON-returning modules get rules that don't fight the schema
  const isJsonMode = JSON_GROUNDED_MODULES.has(mod);
  const sysPrompt = isJsonMode ? buildGroundedJsonSystem(system) : buildGroundedSystem(system);

  // NOTE: deliberately NOT setting generationConfig.responseMimeType here —
  // Gemini rejects JSON mime mode when the googleSearch tool is attached, so
  // the prompt rules above are what enforce the JSON shape.
  const r = await withTimeout(fetch(GEMINI_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: sysPrompt }] },
      contents: toGeminiContents(messages),
      tools: [{ googleSearch: {} }],
      generationConfig: { maxOutputTokens }
    })
  }), 55000);

  const data = await r.json();
  if (!r.ok) throw new Error(`Gemini ${r.status}: ${JSON.stringify(data).slice(0,200)}`);

  const text = extractText(data);
  if (!text) throw new Error("Gemini returned empty response");

  // Truncation guard: a JSON object cut off at the token ceiling fails on the
  // client with the SAME generic parse error as a prose response, which hides
  // the real cause. Report it as its own thing.
  if (isJsonMode) {
    const finish = data?.candidates?.[0]?.finishReason;
    if (finish && finish !== "STOP") {
      throw new Error(`TRUNCATED: model stopped early (${finish}) before completing the JSON. Please retry.`);
    }
  }

  const sources = extractSources(data);
 // STRICT GROUNDING: if zero sources returned for a fact-dependent module,
  // we cannot trust the response — tell the user to retry rather than show
  // potentially hallucinated payer data
  if (sources.length === 0) {
    throw new Error("NO_SOURCES: Gemini could not verify this query with live search results. Please retry.");
  }

  // Inline-marker validation only applies to prose modules — in JSON mode the
  // markers legitimately never appear as loose text.
  if (!isJsonMode && !validateCitations(text, sources)) {
    throw new Error("INVALID_CITATIONS");
  }

  return { text, sources, grounded: true };
}

// ─── Claude: manual backup ONLY ───────────────────────────────────────────────
async function callClaude(system, messages, useSearch, isAnalytical, mod) {
  const tools = useSearch ? [{ type: "web_search_20250305", name: "web_search" }] : [];
  // Same split as the Gemini path — without this, "Try Backup AI" on a failed
  // fishbone hands Claude the prose-citation rules and reproduces the exact
  // parse failure the user was retrying.
  const sysPrompt = isAnalytical
    ? buildAnalyticalSystem(system)
    : (JSON_GROUNDED_MODULES.has(mod) ? buildGroundedJsonSystem(system) : buildGroundedSystem(system));
  // Appeal module gets higher token budget for comprehensive 6-section analysis
  // Appeal, fishbone, enroll, and rvu all produce large structured HTML — give them extra budget
  const maxTokens = (mod === "appeal" || mod === "fishbone" || mod === "enroll" || mod === "rvu") ? 4000 : 2000;

  const r = await fetch(CLAUDE_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      ...(useSearch ? { "anthropic-beta": "web-search-2025-03-05" } : {})
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-20250514",
      max_tokens: maxTokens,
      system: sysPrompt,
      messages: (messages||[]).slice(-3).map(m => ({
        role: m.role==="assistant" ? "assistant" : "user",
        content: String(m.content)
      })),
      ...(tools.length ? { tools } : {})
    })
  });

  if (!r.ok) throw new Error(`Claude ${r.status}: ${await r.text()}`);
  const data = await r.json();

  const text = (data.content||[]).filter(b=>b.type==="text").map(b=>b.text||"").join("").trim();

  // Extract search result URLs from Claude's web_search tool results
  const sources = [];
  const seen = new Set();
  let idx = 1;
  (data.content||[]).filter(b=>b.type==="tool_result").forEach(b => {
    try {
      const parsed = typeof b.content==="string" ? JSON.parse(b.content) : b.content;
      (parsed?.results||[]).forEach(res => {
        if (res.url && !seen.has(res.url)) {
          seen.add(res.url);
          sources.push({ uri: res.url, title: res.title || res.url, index: idx++ });
        }
      });
    } catch {}
  });

  return { text, sources, grounded: sources.length > 0 };
}

// ─── Main handler ─────────────────────────────────────────────────────────────
module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const { system, messages: rawMessages, useBackup = false, module: mod = "" } = req.body || {};

    // Patch 8: Redact PHI from all message content before any AI call
    const messages = (rawMessages || []).map(m => ({
      ...m,
      content: redactPHI(m.content)
    }));

    if (!messages || !Array.isArray(messages) || messages.length === 0)
      return res.status(400).json({ error: "messages array is required" });
    if ((messages[messages.length-1]?.content||"").trim().length < 3)
      return res.status(400).json({ error: "Message content too short" });

    const SENSITIVE_MODULES = new Set([
      "appeal",
      "letters",
      "eob",
      "arnotes",
      "enroll",   // enrollment status is time-sensitive — never cache
      "fishbone"  // now grounded — payer policies/NCCI edits change; never serve stale
    ]);

    const cacheAllowed = !SENSITIVE_MODULES.has(mod);

    const cacheKey = cacheAllowed
      ? getCacheKey(system, messages, mod)
      : null;

    const cached = cacheAllowed
      ? getCached(cacheKey)
      : null;
    if (cached) {
      logger.info("Cache hit", { mod });
      return res.status(200).json({ ...cached, fromCache: true });
    }

    const isAnalytical = ANALYTICAL_MODULES.has(mod);

    // ── Manual Claude backup — user explicitly clicked the button ──────────
    if (useBackup) {
      logger.info("Claude backup — user requested", { mod });
      const t = logger.timer("claude_backup");
      try {
        const { text, sources, grounded } = await callClaude(system, messages, !isAnalytical, isAnalytical, mod);
        t.end({ mod, sources: sources.length });
        if (!text) return res.status(200).json({
          text: "⚠️ Backup AI returned empty. Please check the payer portal directly.",
          grounded: false, sources: [], model: "claude"
        });
        const result = { text, grounded, sources, model: "claude" };
        if (cacheAllowed && cacheKey) setCache(cacheKey, result);
        return res.status(200).json(result);
      } catch (err) {
        t.end({ error: err.message });
        logger.error("Claude backup failed", { mod, error: err.message });
        return res.status(503).json({ error: "Backup AI unavailable. Please try again.", retryable: true });
      }
    }

    // ── Primary: Gemini — no auto-fallback ────────────────────────────────
    const t = logger.timer("gemini_latency");
    try {
      const { text, sources, grounded } = isAnalytical
        ? await callGeminiDirect(system, messages, mod)
        : await callGeminiGrounded(system, messages, mod);

      t.end({ mod, grounded, sources: sources.length });
      logger.info("Gemini success", { mod, grounded, sources: sources.length });
      const result = { text, grounded, sources, model: "gemini" };
      if (cacheAllowed && cacheKey) setCache(cacheKey, result);
      return res.status(200).json(result);

    } catch (err) {
      t.end({ mod, error: err.message });
      // Distinguish no-sources error from real API error for better UX messaging
      const noSources = err.message.startsWith("NO_SOURCES:");
      const truncated = err.message.startsWith("TRUNCATED:");
      logger.warn(noSources ? "Gemini no sources" : truncated ? "Gemini truncated" : "Gemini API error", { mod, error: err.message });
      return res.status(503).json({
        error: noSources
          ? "Could not verify with live sources. Please retry — search grounding may need another attempt."
          : truncated
          ? "The response was cut off before it finished. Please retry, or shorten the description field."
          : "Live data temporarily unavailable. Please retry.",
        retryable: true,
        canUseBackup: true,
        noSources,
        truncated
      });
    }

  } catch (err) {
    logger.error("Fatal error", { error: err.message });
    return res.status(500).json({ error: err.message });
  }
};
