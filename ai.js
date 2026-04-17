// STRICT VERSION WITH FULL GUARDRAILS + FALLBACK

const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent`;
const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";

const LIVE_DATA_PATTERN =
  /\b(real[\s-]?time|live|latest|current|today|recent|payer id|deadline|policy|address|phone|fax|email|contact)\b/i;

const SERVER_ACCURACY_RULES = [
  "SERVER ACCURACY RULES:",
  "- Never guess or fabricate data.",
  "- If live data is required and cannot be verified, explicitly say so.",
  "- Do NOT provide payer IDs, contacts, or deadlines without sources.",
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

function shouldUseGrounding(messages) {
  return (messages || []).some(m => LIVE_DATA_PATTERN.test(m.content || ""));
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
  return `<div class="wbox">I could not verify that current information from live sources. Please check official payer or CMS sources.</div>`;
}

async function withTimeout(promise, ms = 8000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout")), ms))
  ]);
}

async function callClaude(system, messages) {
  const res = await fetch(CLAUDE_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 2000,
      system: buildSystemInstruction(system),
      messages: (messages || []).map(m => ({
        role: "user",
        content: m.content
      }))
    })
  });

  if (!res.ok) throw new Error("Claude failed");
  const data = await res.json();
  return data.content?.[0]?.text || "";
}

module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const { system, messages } = req.body || {};
    const useGrounding = shouldUseGrounding(messages);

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
          tools: useGrounding ? [{ google_search: {} }] : undefined
        })
      }), 8000);

      const data = await response.json();
      if (!response.ok) throw new Error("Gemini failed");

      const text = extractText(data);
      const sources = getSources(data);

      if (useGrounding && sources.length === 0) {
        return res.status(200).json({
          text: unverifiedMessage(),
          grounded: false,
          model: "gemini"
        });
      }

      return res.status(200).json({
        text,
        grounded: sources.length > 0,
        sources,
        model: "gemini"
      });

    } catch (err) {
      const claudeText = await callClaude(system, messages);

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
