// FIXED VERSION — Real-time grounding always on + Claude web search fallback

const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent`;
const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";

// ─── REMOVED keyword-gating: payer data ALWAYS needs grounding ───────────────

const SERVER_ACCURACY_RULES = [
  "SERVER ACCURACY RULES:",
  "- Never guess or fabricate data.",
  "- If live data is required and cannot be verified, explicitly say so.",
  "- Do NOT provide payer IDs, contacts, or deadlines without verified sources.",
  "- Always use web search to verify current payer policies, IDs, and contacts.",
  "- Prefer official payer websites, CMS.gov, or CAQH sources.",
].join("\n");

function toGeminiContents(messages) {
  return (messages || []).map(m => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.content) }]
  }));
}

function extractText(data) {
  return data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("").trim() || "";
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

function unverifiedMessage() {
  return `<div class="wbox">⚠️ Could not verify this information from live sources. Please check the official payer website or CMS.gov directly.</div>`;
}

async function withTimeout(promise, ms = 12000) { // FIX: increased from 8s → 12s
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), ms))
  ]);
}

// FIX: Claude fallback now uses web_search tool for real-time grounded answers
async function callClaude(system, messages) {
  const res = await fetch(CLAUDE_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "web-search-2025-03-05"  // enable web search
    },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001",  // FIX: Haiku = higher rate limits, faster, cheaper
      max_tokens: 800,                      // FIX: reduced to stay under token budget
      system: buildSystemInstruction(system),
      messages: (messages || []).slice(-3).map(m => ({  // FIX: only last 3 turns needed
        role: m.role === "assistant" ? "assistant" : "user",
        content: String(m.content)
      })),
      // FIX: add web search tool so Claude doesn't hallucinate payer data
      tools: [
        {
          type: "web_search_20250305",
          name: "web_search"
        }
      ]
    })
  });

  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Claude failed: ${res.status} — ${errBody}`);
  }

  const data = await res.json();

  // Extract text from all content blocks (Claude may interleave tool use + text)
  const text = (data.content || [])
    .filter(b => b.type === "text")
    .map(b => b.text || "")
    .join("")
    .trim();

  // Collect any web search result sources Claude used
  const sources = (data.content || [])
    .filter(b => b.type === "tool_result")
    .flatMap(b => {
      try {
        const parsed = typeof b.content === "string" ? JSON.parse(b.content) : b.content;
        return (parsed?.results || []).map(r => r.url).filter(Boolean);
      } catch {
        return [];
      }
    });

  return { text, sources };
}

module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const { system, messages } = req.body || {};

    // ── Try Gemini with grounding ALWAYS ON (not keyword-gated) ───────────────
    try {
      const response = await withTimeout(fetch(GEMINI_URL, {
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
          tools: [{ google_search: {} }]  // FIX: always grounded, not conditional
        })
      }), 12000);

      const data = await response.json();
      if (!response.ok) throw new Error(`Gemini error: ${response.status}`);

      const text = extractText(data);
      const sources = getSources(data);

      // If grounding returned no sources, warn the user
      if (sources.length === 0) {
        return res.status(200).json({
          text: unverifiedMessage(),
          grounded: false,
          sources: [],
          model: "gemini"
        });
      }

      return res.status(200).json({
        text,
        grounded: true,
        sources,
        model: "gemini"
      });

    } catch (geminiErr) {
      console.warn("Gemini failed, falling back to Claude with web search:", geminiErr.message);

      // ── Claude fallback — now with real-time web search ────────────────────
      const { text: claudeText, sources: claudeSources } = await callClaude(system, messages);

      if (!claudeText) {
        return res.status(200).json({
          text: unverifiedMessage(),
          grounded: false,
          sources: [],
          model: "claude"
        });
      }

      return res.status(200).json({
        text: claudeText,
        grounded: claudeSources.length > 0,
        sources: claudeSources,
        model: "claude"
      });
    }

  } catch (error) {
    console.error("ai.js fatal error:", error);
    return res.status(500).json({ error: error.message });
  }
};
