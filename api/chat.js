const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent`;
const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";

const LIVE_DATA_PATTERN =
  /\b(real[\s-]?time|live|latest|current|currently|today|yesterday|tomorrow|recent|recently|as of|up[-\s]?to[-\s]?date|news|price|stock|score|weather|market cap|exchange rate|phone|fax|email|website|portal|url|link|address|contact|payer id|timely filing|deadline|effective date|policy update|policy changes|provider services|customer service|claims address|appeal address|mailing address|fax number|call center|hotline)\b/i;

const SERVER_ACCURACY_RULES = [
  "SERVER ACCURACY RULES:",
  "- Never invent or guess current, real-time, or recently changed facts.",
  "- Never fabricate phone numbers, URLs, payer IDs, contacts, deadlines, policy changes, or statistics.",
  "- If a request depends on current verification, answer only from grounded live sources.",
  "- If live verification is unavailable, explicitly say you could not verify the current information and do not speculate.",
].join("\n");

function toGeminiContents(messages) {
  return (messages || []).map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: String(m.content) }],
  }));
}

function extractText(data) {
  return data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("").trim() || "";
}

function shouldUseGrounding(messages) {
  return (messages || []).some(
    (m) => m?.content && LIVE_DATA_PATTERN.test(String(m.content))
  );
}

function buildSystemInstruction(system) {
  return [system || "", SERVER_ACCURACY_RULES].join("\n\n");
}

function getGroundingMetadata(data) {
  return data?.candidates?.[0]?.groundingMetadata || null;
}

function extractSources(meta) {
  const chunks = meta?.groundingChunks || [];
  const seen = new Set();
  const sources = [];

  chunks.forEach((c) => {
    const uri = c?.web?.uri;
    if (uri && !seen.has(uri)) {
      seen.add(uri);
      sources.push({ title: c.web.title || uri, uri });
    }
  });

  return sources;
}

function addSources(text, sources) {
  if (!sources.length) return text;
  const list = sources.map(s => `<li><a href="${s.uri}" target="_blank">${s.title}</a></li>`).join("");
  return `${text}<div>Verified Sources:</div><ul>${list}</ul>`;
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
            tools: useGrounding ? [{ google_search: {} }] : undefined
          })
        }),
        8000
      );

      const data = await response.json();
      if (!response.ok) throw new Error("Gemini failed");

      const text = extractText(data);
      if (!text) throw new Error("Empty response");

      const sources = extractSources(getGroundingMetadata(data));

      return res.status(200).json({
        text: addSources(text, sources),
        model: "gemini",
        sources
      });

    } catch (err) {
      const claudeText = await callClaude(system, messages);

      return res.status(200).json({
        text: claudeText,
        model: "claude",
        sources: []
      });
    }

  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};
