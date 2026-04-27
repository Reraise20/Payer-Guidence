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

// ─── In-memory cache ─────────────────────────────────────────────────────────
// Key: hash of (last user message + system prompt snippet)
// Value: { text, sources, grounded, cachedAt }
const responseCache = new Map();

function getCacheKey(system, messages) {
  const lastUserMsg = (messages || [])
    .filter(m => m.role === "user")
    .slice(-1)[0]?.content || "";
  const systemSnippet = (system || "").slice(0, 80);
  return `${systemSnippet}||${lastUserMsg}`.toLowerCase().trim();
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

async function withTimeout(promise, ms = 12000) {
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
          maxOutputTokens: 1000 // FIX: cap added — was uncapped before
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
      max_tokens: 800,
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
    const { system, messages, useBackup = false } = req.body || {};

    const cacheKey = getCacheKey(system, messages);

    // ── Cache hit — skip API call entirely ───────────────────────────────────
    const cached = getCached(cacheKey);
    if (cached) {
      console.log("Cache hit:", cacheKey.slice(0, 60));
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
      console.log("Manual Claude backup requested");
      try {
        const { text, sources } = await callClaude(system, messages);
        if (!text) {
          return res.status(200).json({
            text: "⚠️ Backup AI also couldn't retrieve live data. Please check the payer website directly.",
            grounded: false,
            sources: [],
            model: "claude"
          });
        }
        const result = {
          text,
          grounded: sources.length > 0,
          sources,
          model: "claude"
        };
        setCache(cacheKey, result);
        return res.status(200).json(result);
      } catch (claudeErr) {
        console.error("Claude backup failed:", claudeErr.message);
        return res.status(503).json({
          error: "Backup AI unavailable. Please try again.",
          retryable: true
        });
      }
    }

    // ── Primary: Gemini with grounding ───────────────────────────────────────
    try {
      const { text, sources } = await callGemini(system, messages);

      // Gemini returned a response but grounding found no sources
      if (sources.length === 0) {
        return res.status(200).json({
          text: "⚠️ Live sources could not be verified for this query. Please check the official payer website or CMS.gov directly.",
          grounded: false,
          sources: [],
          model: "gemini",
          canRetry: true  // Frontend can show a "Try backup AI" button
        });
      }

      const result = { text, grounded: true, sources, model: "gemini" };
      setCache(cacheKey, result);
      return res.status(200).json(result);

    } catch (geminiErr) {
      console.warn("Gemini failed:", geminiErr.message);

      // ── NO auto-fallback — return retryable error instead ─────────────────
      // Frontend should show: "Live data unavailable — [Retry] or [Try backup AI]"
      return res.status(503).json({
        error: "Live payer data is temporarily unavailable. Please retry.",
        retryable: true,   // Frontend shows a Retry button
        canUseBackup: true // Frontend shows a "Try backup AI" button → resend with useBackup: true
      });
    }

  } catch (error) {
    console.error("ai.js fatal error:", error);
    return res.status(500).json({ error: error.message });
  }
};
