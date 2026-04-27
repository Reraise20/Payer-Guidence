// OPTIMIZED VERSION
// Changes from previous version:
//   1. No auto-fallback to Claude — Gemini failures return a retryable error
//   2. In-memory session cache (60 min TTL) — prevents duplicate grounded calls
//   3. Claude is manual-only via { useBackup: true } in request body
//   4. Added maxOutputTokens cap on Gemini to prevent oversized responses
//   5. google_search grounding stays ALWAYS ON — that's the product

const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent`;
const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";

const CACHE_TTL_MS = 60 * 60 * 1000; // 60 minutes

// Modules that work on user-supplied data — grounding not required for accuracy
// For all other modules (payer, timely, phone, appeal, docs, gi, modifier, letters)
// an ungrounded response is unreliable and should NOT be shown as a real answer.
const ANALYTICAL_MODULES = new Set([
  "fishbone",  // user describes the problem — AI reasons on it
  "arnotes",   // user fills in what happened — AI formats it
  "eob",       // user pastes ERA/EOB — AI interprets codes
  "aging",     // user provides claim list — AI prioritizes
  "patterns",  // user-logged denial log — AI analyzes
  "secondary"  // user provides primary EOB figures — AI calculates COB
]);

// ─── Structured logger ────────────────────────────────────────────────────────
// Outputs JSON lines — compatible with Vercel log drain, Datadog, Logtail, etc.
// Each log line includes: level, timestamp, module, message, and optional data.
function log(level, msg, data = {}) {
  const entry = {
    level,
    ts: new Date().toISOString(),
    msg,
    ...data
  };
  if (level === "error") {
    console.error(JSON.stringify(entry));
  } else {
    console.log(JSON.stringify(entry));
  }
}
const logger = {
  info:  (msg, d) => log("info",  msg, d),
  warn:  (msg, d) => log("warn",  msg, d),
  error: (msg, d) => log("error", msg, d),
  // Tracks latency — call start(), then end() to emit a timing log
  timer: (label) => {
    const t0 = Date.now();
    return { end: (extra = {}) => log("info", label, { ms: Date.now() - t0, ...extra }) };
  }
};
// Key: hash of (last user message + system prompt snippet)
// Value: { text, sources, grounded, cachedAt }
const responseCache = new Map();

function getCacheKey(system, messages, mod) {
  const lastUserMsg = (messages || [])
    .filter(m => m.role === "user")
    .slice(-1)[0]?.content || "";
  const systemSnippet = (system || "").slice(0, 80);
  const module = (mod || "unknown").toLowerCase().trim();
  // Include module so "payer guidance" and "fishbone" with similar text don't collide
  return `${module}||${systemSnippet}||${lastUserMsg}`.toLowerCase().trim();
}

function getCached(key) {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > CACHE_TTL_MS) {
    responseCache.delete(key);
    return null;
  }
  return entry;
}

function setCache(key, value) {
  // Prevent unbounded growth — evict oldest if over 200 entries
  if (responseCache.size >= 200) {
    const oldestKey = responseCache.keys().next().value;
    responseCache.delete(oldestKey);
  }
  responseCache.set(key, { ...value, cachedAt: Date.now() });
}

// ─── Accuracy rules injected into every system prompt ────────────────────────
const SERVER_ACCURACY_RULES = [
  "SERVER ACCURACY RULES:",
  "- Never guess or fabricate data.",
  "- If live data is required and cannot be verified, explicitly say so.",
  "- Do NOT provide payer IDs, contacts, or deadlines without verified sources.",
  "- Always use web search to verify current payer policies, IDs, and contacts.",
  "- Prefer official payer websites, CMS.gov, or CAQH sources.",
].join("\n");

// ─── Helpers ─────────────────────────────────────────────────────────────────
function toGeminiContents(messages) {
  return (messages || []).map(m => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.content) }]
  }));
}

function extractText(data) {
  return data?.candidates?.[0]?.content?.parts
    ?.map(p => p.text || "")
    .join("")
    .trim() || "";
}

function buildSystemInstruction(system) {
  return [system || "", SERVER_ACCURACY_RULES].join("\n\n");
}

function getSources(data) {
  const chunks = data?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
  const sources = [];
  const seen = new Set();
  chunks.forEach(c => {
    const uri = c?.web?.uri;
    if (uri && !seen.has(uri)) {
      seen.add(uri);
      sources.push(uri);
    }
  });
  return sources;
}

async function withTimeout(promise, ms = 25000) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Timeout")), ms)
    )
  ]);
}

// ─── Gemini (primary) ────────────────────────────────────────────────────────
async function callGemini(system, messages) {
  const response = await withTimeout(
    fetch(GEMINI_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": process.env.GEMINI_API_KEY
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: buildSystemInstruction(system) }]
        },
        contents: toGeminiContents(messages),
        tools: [{ google_search: {} }], // always grounded — non-negotiable
        generationConfig: {
          maxOutputTokens: 3000 // Increased from 1000 — complex scripts/analyses need 2000–3000+
        }
      })
    }),
    12000
  );

  const data = await response.json();
  if (!response.ok) throw new Error(`Gemini error ${response.status}: ${JSON.stringify(data)}`);

  const text = extractText(data);
  const sources = getSources(data);
  return { text, sources };
}

// ─── Claude (manual backup only) ─────────────────────────────────────────────
// Only called when the frontend explicitly sends { useBackup: true }
// NOT auto-triggered on Gemini failure — that was the spike source
async function callClaude(system, messages) {
  const res = await fetch(CLAUDE_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "web-search-2025-03-05"
    },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 2000, // Increased from 800 — backup responses were also truncated
      system: buildSystemInstruction(system),
      messages: (messages || []).slice(-3).map(m => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: String(m.content)
      })),
      tools: [{ type: "web_search_20250305", name: "web_search" }]
    })
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Claude failed: ${res.status} — ${errBody}`);
  }

  const data = await res.json();

  const text = (data.content || [])
    .filter(b => b.type === "text")
    .map(b => b.text || "")
    .join("")
    .trim();

  const sources = (data.content || [])
    .filter(b => b.type === "tool_result")
    .flatMap(b => {
      try {
        const parsed =
          typeof b.content === "string" ? JSON.parse(b.content) : b.content;
        return (parsed?.results || []).map(r => r.url).filter(Boolean);
      } catch {
        return [];
      }
    });

  return { text, sources };
}

// ─── Main handler ─────────────────────────────────────────────────────────────
module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const { system, messages, useBackup = false, module: mod = "" } = req.body || {};

    // ── Basic backend input guard ────────────────────────────────────────────
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      logger.warn("Bad request — missing messages", { mod });
      return res.status(400).json({ error: "messages array is required" });
    }
    const lastMsg = (messages[messages.length - 1]?.content || "").slice(0, 12000);
    if (lastMsg.trim().length < 3) {
      return res.status(400).json({ error: "Message content too short" });
    }

    const cacheKey = getCacheKey(system, messages, mod);

    // ── Cache hit — skip API call entirely ───────────────────────────────────
    const cached = getCached(cacheKey);
    if (cached) {
      logger.info("Cache hit", { mod, key: cacheKey.slice(0, 60) });
      return res.status(200).json({
        text: cached.text,
        grounded: cached.grounded,
        sources: cached.sources,
        model: cached.model,
        fromCache: true
      });
    }

    // ── Manual Claude backup (triggered by frontend button, not auto) ─────────
    if (useBackup) {
      logger.info("Claude backup requested", { mod });
      const t = logger.timer("claude_latency");
      try {
        const { text, sources } = await callClaude(system, messages);
        t.end({ mod, sources: sources.length });
        if (!text) {
          logger.warn("Claude returned empty text", { mod });
          return res.status(200).json({
            text: "⚠️ Backup AI also couldn't retrieve live data. Please check the payer website directly.",
            grounded: false,
            sources: [],
            model: "claude"
          });
        }
        const result = { text, grounded: sources.length > 0, sources, model: "claude" };
        setCache(cacheKey, result);
        return res.status(200).json(result);
      } catch (claudeErr) {
        logger.error("Claude backup failed", { mod, error: claudeErr.message });
        return res.status(503).json({
          error: "Backup AI unavailable. Please try again.",
          retryable: true
        });
      }
    }

    // ── Primary: Gemini with grounding ───────────────────────────────────────
    const t = logger.timer("gemini_latency");
    try {
      const { text, sources } = await callGemini(system, messages);
      t.end({ mod, sources: sources.length, grounded: sources.length > 0 });

      const isAnalytical = ANALYTICAL_MODULES.has(mod);

      if (sources.length === 0) {
        if (isAnalytical && text) {
          logger.info("Ungrounded response — analytical module, returning text", { mod });
          const result = { text, grounded: false, sources: [], model: "gemini", canRetry: true };
          setCache(cacheKey, result);
          return res.status(200).json(result);
        }
        logger.warn("Ungrounded response — fact-dependent module, blocking", { mod });
        return res.status(200).json({
          text: "",
          grounded: false,
          sources: [],
          model: "gemini",
          canRetry: true
        });
      }

      const result = { text, grounded: true, sources, model: "gemini" };
      setCache(cacheKey, result);
      logger.info("Gemini success", { mod, sources: sources.length });
      return res.status(200).json(result);

    } catch (geminiErr) {
      t.end({ mod, error: geminiErr.message });
      logger.warn("Gemini failed", { mod, error: geminiErr.message });
      return res.status(503).json({
        error: "Live payer data is temporarily unavailable. Please retry.",
        retryable: true,
        canUseBackup: true
      });
    }

  } catch (error) {
    logger.error("Fatal handler error", { error: error.message, stack: error.stack });
    return res.status(500).json({ error: error.message });
  }
};
