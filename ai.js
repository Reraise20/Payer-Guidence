// STRICT V3 - FULL LOCKDOWN (NO HALLUCINATION PATH)

const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent`;
const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";

const SENSITIVE_PATTERN =
  /\b(payer|insurance|bcbs|claims?|authorization|auth|contact|phone|fax|email|address|payer id|deadline|policy)\b/i;

const SERVER_ACCURACY_RULES = [
  "SERVER ACCURACY RULES:",
  "- Never guess or fabricate data.",
  "- If live data cannot be verified, explicitly say so.",
  "- Do NOT provide payer contacts, IDs, or deadlines without sources.",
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
  const seen = new Set();
  return chunks.map(c => c?.web?.uri).filter(u => u && !seen.has(u) && seen.add(u));
}

function unverifiedMessage() {
  return `<div class="wbox">⚠️ Could not verify this information from live sources. Please check official payer or CMS sources.</div>`;
}

async function withTimeout(promise, ms = 12000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), ms))
  ]);
}

// Claude strictly used ONLY for NON-sensitive queries
async function callClaude(system, messages) {
  const res = await fetch(CLAUDE_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-20250514",
      max_tokens: 1500,
      system: buildSystemInstruction(system),
      messages: (messages || []).map(m => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: String(m.content)
      }))
    })
  });

  if (!res.ok) throw new Error("Claude failed");
  const data = await res.json();
  return (data.content || []).filter(b => b.type === "text").map(b => b.text).join("");
}

module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const { system, messages } = req.body || {};
    const isSensitive = (messages || []).some(m => SENSITIVE_PATTERN.test(m.content || ""));

    // ── GEMINI ALWAYS FIRST (GROUNDING REQUIRED) ──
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
          tools: [{ google_search: {} }]
        })
      }), 12000);

      const data = await response.json();
      if (!response.ok) throw new Error("Gemini failed");

      const text = extractText(data);
      const sources = getSources(data);

      // 🔒 HARD BLOCK
      if (!sources.length) {
        return res.status(200).json({
          text: unverifiedMessage(),
          grounded: false,
          blocked: true,
          model: "blocked"
        });
      }

      return res.status(200).json({
        text,
        grounded: true,
        sources,
        model: "gemini"
      });

    } catch (err) {

      // 🔒 IF SENSITIVE → NEVER FALLBACK
      if (isSensitive) {
        return res.status(200).json({
          text: unverifiedMessage(),
          grounded: false,
          blocked: true,
          model: "blocked"
        });
      }

      // ✅ NON-SENSITIVE → Claude allowed
      const claudeText = await callClaude(system, messages);

      if (!claudeText) {
        return res.status(200).json({
          text: unverifiedMessage(),
          grounded: false,
          blocked: true,
          model: "blocked"
        });
      }

      return res.status(200).json({
        text: claudeText,
        grounded: false,
        sources: [],
        model: "claude"
      });
    }

  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};
