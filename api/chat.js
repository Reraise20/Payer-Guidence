const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent`;

// 🔥 Simple in-memory cache (works on Vercel instance)
const cache = new Map();

// ⏱️ Throttle control
let lastCallTime = 0;

// 🧠 Convert messages
function toGeminiContents(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.content)
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.content) }],
    }));
}

// 🧠 Extract response text
function extractText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts.map(p => p.text || "").join("").trim();
}

// ⏳ Throttle (1 request/sec)
async function throttle() {
  const now = Date.now();
  if (now - lastCallTime < 1000) {
    await new Promise(r => setTimeout(r, 1000));
  }
  lastCallTime = Date.now();
}

// 🔁 Retry with exponential backoff
async function callGemini(body, retries = 3) {
  try {
    await throttle();

    const res = await fetch(GEMINI_URL, body);

    if (res.status === 429 && retries > 0) {
      const wait = 2000 * (4 - retries);
      await new Promise(r => setTimeout(r, wait));
      return callGemini(body, retries - 1);
    }

    return res;
  } catch (err) {
    if (retries > 0) {
      await new Promise(r => setTimeout(r, 2000));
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
    return res.status(500).json({ error: "Missing GEMINI_API_KEY" });
  }

  try {
    const { system, messages } = req.body || {};

    // 🔑 Cache key (important for your CPT use case)
    const cacheKey = JSON.stringify({ system, messages });

    // ⚡ Return cached response
    if (cache.has(cacheKey)) {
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
          temperature: 0.4,
          maxOutputTokens: 600, // ✅ reduced
        },
      }),
    };

    const response = await callGemini(requestBody);
    const data = await response.json();

    if (!response.ok) {
      if (response.status === 429) {
        return res.status(429).json({
          error: "Server busy (rate limit). Please retry in a few seconds.",
          retryAfter: 10,
        });
      }

      return res.status(response.status).json({
        error: data?.error?.message || "Gemini request failed",
      });
    }

    const text = extractText(data);

    if (!text) {
      return res.status(502).json({ error: "Empty response from Gemini" });
    }

    // 💾 Store in cache
    cache.set(cacheKey, text);

    // Optional: limit cache size
    if (cache.size > 100) {
      const firstKey = cache.keys().next().value;
      cache.delete(firstKey);
    }

    return res.status(200).json({ text });

  } catch (err) {
    return res.status(500).json({
      error: err?.message || "Unexpected server error",
    });
  }
};