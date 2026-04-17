// api/chat.js — Vercel Serverless Function for PayerIQ
// Gemini API key stored in Vercel Environment Variable: GEMINI_API_KEY

const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent`;

// Simple in-memory cache (per Vercel instance)
const cache = new Map();

// Throttle control
let lastCallTime = 0;

// Convert messages from {role, content} to Gemini contents format
function toGeminiContents(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.content)
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.content) }],
    }));
}

// Extract text from Gemini response
function extractText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts.map((p) => p.text || "").join("").trim();
}

// Throttle: max 1 request/sec
async function throttle() {
  const now = Date.now();
  const wait = 1000 - (now - lastCallTime);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCallTime = Date.now();
}

// Retry with exponential backoff on 429
async function callGemini(body, retries = 3) {
  try {
    await throttle();
    const res = await fetch(GEMINI_URL, body);
    if (res.status === 429 && retries > 0) {
      await new Promise((r) => setTimeout(r, 2000 * (4 - retries)));
      return callGemini(body, retries - 1);
    }
    return res;
  } catch (err) {
    if (retries > 0) {
      await new Promise((r) => setTimeout(r, 2000));
      return callGemini(body, retries - 1);
    }
    throw err;
  }
}

module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  if (!process.env.GEMINI_API_KEY) {
    return res.status(500).json({ error: "Missing GEMINI_API_KEY in Vercel environment variables" });
  }

  try {
    const { system, messages, max_tokens } = req.body || {};

    // TOKEN LIMIT LOGIC:
    // - Normal queries (denial analysis, auth, general): 1200 tokens — detailed but fast
    // - Appeal letter generation: client sends max_tokens:4000 — allow up to 4000
    // - Hard cap at 4000 to prevent runaway costs
    const requestedTokens = parseInt(max_tokens) || 1200;
    const maxOutputTokens = Math.min(Math.max(requestedTokens, 600), 4000);
    const isLongForm = maxOutputTokens > 1500; // appeal letter mode

    // Cache key — skip caching for long-form (appeal letters are unique)
    const cacheKey = isLongForm ? null : JSON.stringify({ system, messages });

    if (cacheKey && cache.has(cacheKey)) {
      return res.status(200).json({ text: cache.get(cacheKey), cached: true });
    }

    const requestBody = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": process.env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        systemInstruction: system
          ? { parts: [{ text: String(system) }] }
          : undefined,
        contents: toGeminiContents(messages),
        generationConfig: {
          temperature: isLongForm ? 0.2 : 0.4,
          maxOutputTokens,
        },
      }),
    };

    const response = await callGemini(requestBody);
    const data = await response.json();

    if (!response.ok) {
      if (response.status === 429) {
        return res.status(429).json({
          error: "Server busy — please retry in a few seconds.",
          retryAfter: 10,
        });
      }
      return res.status(response.status).json({
        error: data?.error?.message || `Gemini API error ${response.status}`,
      });
    }

    const text = extractText(data);

    if (!text) {
      return res.status(502).json({ error: "Empty response from Gemini" });
    }

    // Cache normal responses only (not appeal letters)
    if (cacheKey) {
      cache.set(cacheKey, text);
      if (cache.size > 100) {
        const firstKey = cache.keys().next().value;
        cache.delete(firstKey);
      }
    }

    return res.status(200).json({ text });

  } catch (err) {
    console.error("PayerIQ /api/chat error:", err);
    return res.status(500).json({
      error: err?.message || "Unexpected server error",
    });
  }
};
