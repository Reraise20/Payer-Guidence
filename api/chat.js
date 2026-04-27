// chat.js v4
// Gemini is primary. On failure → return retryable error to frontend.
// Claude ONLY runs when frontend explicitly sends { useBackup: true }.
// Zero auto-fallback. Zero surprise credit burns.

const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent`;
const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";
const CACHE_TTL_MS = 60 * 60 * 1000;

// These modules work purely on user-supplied text — no web search needed
const ANALYTICAL_MODULES = new Set([
  "fishbone", "arnotes", "eob", "aging", "patterns", "secondary", "kb"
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

// ─── Shared helpers ───────────────────────────────────────────────────────────
const ACCURACY_RULES = [
  "SERVER ACCURACY RULES:",
  "- Never fabricate payer IDs, contacts, deadlines, or policy details.",
  "- If live data cannot be verified, say so explicitly.",
  "- Prefer official payer websites, CMS.gov, or CAQH sources.",
  "- For analytical tasks (formatting, summarizing user input), be direct and thorough.",
].join("\n");

function buildSystem(system) {
  return [system||"", ACCURACY_RULES].join("\n\n");
}
function toGeminiContents(messages) {
  return (messages||[]).map(m => ({
    role: m.role==="assistant" ? "model" : "user",
    parts: [{ text: String(m.content) }]
  }));
}
function extractText(data) {
  return data?.candidates?.[0]?.content?.parts?.map(p=>p.text||"").join("").trim() || "";
}
function getSources(data) {
  const seen = new Set();
  return (data?.candidates?.[0]?.groundingMetadata?.groundingChunks||[])
    .map(c=>c?.web?.uri)
    .filter(u => u && !seen.has(u) && seen.add(u));
}
async function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_,rej) => setTimeout(()=>rej(new Error(`Timeout after ${ms}ms`)), ms))
  ]);
}

// ─── Gemini: no grounding (analytical modules) ────────────────────────────────
async function callGeminiDirect(system, messages) {
  const r = await withTimeout(fetch(GEMINI_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: buildSystem(system) }] },
      contents: toGeminiContents(messages),
      generationConfig: { maxOutputTokens: 3000 }
    })
  }), 25000);

  const data = await r.json();
  if (!r.ok) throw new Error(`Gemini ${r.status}: ${JSON.stringify(data).slice(0,200)}`);
  const text = extractText(data);
  if (!text) throw new Error("Gemini returned empty response");
  return { text, sources: [], grounded: false };
}

// ─── Gemini: with grounding (fact-dependent modules) ──────────────────────────
async function callGeminiGrounded(system, messages) {
  const r = await withTimeout(fetch(GEMINI_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: buildSystem(system) }] },
      contents: toGeminiContents(messages),
      tools: [{ googleSearch: {} }],
      generationConfig: { maxOutputTokens: 3000 }
    })
  }), 20000);

  const data = await r.json();
  if (!r.ok) throw new Error(`Gemini ${r.status}: ${JSON.stringify(data).slice(0,200)}`);
  const text = extractText(data);
  if (!text) throw new Error("Gemini returned empty response");
  const sources = getSources(data);
  // Return text always — grounded=false just shows a badge, never hides the answer
  return { text, sources, grounded: sources.length > 0 };
}

// ─── Claude: manual backup ONLY ───────────────────────────────────────────────
async function callClaude(system, messages, useSearch) {
  const headers = {
    "Content-Type": "application/json",
    "x-api-key": process.env.ANTHROPIC_API_KEY,
    "anthropic-version": "2023-06-01",
    ...(useSearch ? { "anthropic-beta": "web-search-2025-03-05" } : {})
  };
  const body = {
    model: "claude-haiku-4-5-20251001",
    max_tokens: 2000,
    system: buildSystem(system),
    messages: (messages||[]).slice(-3).map(m => ({
      role: m.role==="assistant" ? "assistant" : "user",
      content: String(m.content)
    })),
    ...(useSearch ? { tools: [{ type: "web_search_20250305", name: "web_search" }] } : {})
  };

  const r = await fetch(CLAUDE_API_URL, { method: "POST", headers, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`Claude ${r.status}: ${await r.text()}`);

  const data = await r.json();
  const text = (data.content||[]).filter(b=>b.type==="text").map(b=>b.text||"").join("").trim();
  const sources = (data.content||[])
    .filter(b=>b.type==="tool_result")
    .flatMap(b => {
      try { return (JSON.parse(b.content)?.results||[]).map(r=>r.url).filter(Boolean); }
      catch { return []; }
    });
  return { text, sources, grounded: sources.length > 0 };
}

// ─── Main handler ─────────────────────────────────────────────────────────────
module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const { system, messages, useBackup = false, module: mod = "" } = req.body || {};

    if (!messages || !Array.isArray(messages) || messages.length === 0)
      return res.status(400).json({ error: "messages array is required" });
    if ((messages[messages.length-1]?.content||"").trim().length < 3)
      return res.status(400).json({ error: "Message content too short" });

    const cacheKey = getCacheKey(system, messages, mod);
    const cached = getCached(cacheKey);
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
        const { text, sources, grounded } = await callClaude(system, messages, !isAnalytical);
        t.end({ mod, sources: sources.length });
        if (!text) return res.status(200).json({
          text: "⚠️ Backup AI returned empty. Please check the payer portal directly.",
          grounded: false, sources: [], model: "claude"
        });
        const result = { text, grounded, sources, model: "claude" };
        setCache(cacheKey, result);
        return res.status(200).json(result);
      } catch (err) {
        t.end({ error: err.message });
        logger.error("Claude backup failed", { mod, error: err.message });
        return res.status(503).json({ error: "Backup AI unavailable. Please try again.", retryable: true });
      }
    }

    // ── Primary: Gemini only — no auto-fallback ────────────────────────────
    const t = logger.timer("gemini_latency");
    try {
      const { text, sources, grounded } = isAnalytical
        ? await callGeminiDirect(system, messages)
        : await callGeminiGrounded(system, messages);

      t.end({ mod, grounded, sources: sources.length });
      logger.info("Gemini success", { mod, grounded });
      const result = { text, grounded, sources, model: "gemini" };
      setCache(cacheKey, result);
      return res.status(200).json(result);

    } catch (err) {
      t.end({ mod, error: err.message });
      logger.warn("Gemini failed", { mod, error: err.message });
      // Return retryable error — NO auto Claude call
      return res.status(503).json({
        error: "Live data temporarily unavailable. Please retry.",
        retryable: true,
        canUseBackup: true  // tells frontend to show the "Try Backup AI" button
      });
    }

  } catch (err) {
    logger.error("Fatal error", { error: err.message });
    return res.status(500).json({ error: err.message });
  }
};
