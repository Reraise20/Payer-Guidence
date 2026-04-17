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
  "- Distinguish official payer/CMS policy from inference, and mention relevant dates when available.",
].join("\n");

function toGeminiContents(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((message) => message && message.content)
    .map((message) => ({
      role: message.role === "assistant" ? "model" : "user",
      parts: [{ text: String(message.content) }],
    }));
}

function extractText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts.map((p) => p.text || "").join("").trim();
}

function shouldUseGrounding(messages, groundingMode) {
  if (groundingMode === true || groundingMode === "always") return true;
  if (groundingMode === false || groundingMode === "never") return false;

  return (messages || []).some(
    (m) => m?.content && LIVE_DATA_PATTERN.test(String(m.content))
  );
}

function buildSystemInstruction(system) {
  return [system || "", SERVER_ACCURACY_RULES].join("\n\n");
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function getGroundingMetadata(data) {
  return data?.candidates?.[0]?.groundingMetadata || null;
}

function extractGroundedSources(meta) {
  const chunks = meta?.groundingChunks;
  if (!Array.isArray(chunks)) return [];

  const seen = new Set();
  const sources = [];

  chunks.forEach((c) => {
    const uri = c?.web?.uri;
    if (uri && !seen.has(uri)) {
      seen.add(uri);
      sources.push({
        title: c.web.title || uri,
        uri,
      });
    }
  });

  return sources;
}

function addGroundingFooter(text, sources) {
  if (!sources.length) return text;

  const list = sources
    .map(
      (s) =>
        `<li><a href="${escapeHtml(s.uri)}" target="_blank" rel="noopener noreferrer">${escapeHtml(
          s.title
        )}</a></li>`
    )
    .join("");

  return [
    text,
    '<div class="tbox">Live data verified using grounded web search.</div>',
    `<ul>${list}</ul>`
  ].join("");
}

function buildUngroundedLiveDataMessage() {
  return '<div class="wbox">I could not verify that current information from live sources.</div>';
}

/* ---------------- Timeout ---------------- */
async function withTimeout(promise, ms = 8000) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Timeout")), ms)
    ),
  ]);
}

/* ---------------- Claude ---------------- */
async function callClaude(system, messages) {
  const res = await fetch(CLAUDE_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.CLAUDE_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-3-5-sonnet-latest",
      max_tokens: 1200,
      system: buildSystemInstruction(system),
      messages: (messages || []).map((m) => ({
        role: m.role === "assistant" ? "assistant" : "user",
        content: m.content,
      })),
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error("Claude failed: " + err);
  }

  const data = await res.json();
  return data.content?.[0]?.text || "";
}

/* ---------------- MAIN ---------------- */
module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  if (!process.env.GEMINI_API_KEY) {
    return res.status(500).json({ error: "Missing GEMINI_API_KEY" });
  }

  try {
    const { system, messages, groundingMode } = req.body || {};
    const useGrounding = shouldUseGrounding(messages, groundingMode);

    let text = "";
    let usedModel = "gemini";

    try {
      const response = await withTimeout(
        fetch(GEMINI_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": process.env.GEMINI_API_KEY,
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [{ text: buildSystemInstruction(system) }],
            },
            contents: toGeminiContents(messages),
            tools: useGrounding ? [{ google_search: {} }] : undefined,
            generationConfig: {
              temperature: useGrounding ? 0.15 : 0.4,
              maxOutputTokens: 1400,
            },
          }),
        }),
        8000
      );

      const data = await response.json();

      if (!response.ok) {
        const msg = data?.error?.message || "Gemini failed";

        if (
          msg.toLowerCase().includes("overloaded") ||
          msg.toLowerCase().includes("high demand") ||
          response.status >= 500
        ) {
          throw new Error("Gemini overloaded");
        }

        return res.status(response.status).json({ error: msg });
      }

      text = extractText(data);
      if (!text) throw new Error("Empty Gemini response");

      const sources = extractGroundedSources(getGroundingMetadata(data));

      if (useGrounding && !sources.length) {
        return res.status(200).json({
          text: buildUngroundedLiveDataMessage(),
          grounded: false,
          liveQuery: true,
          sources: [],
          model: usedModel,
        });
      }

      return res.status(200).json({
        text: useGrounding ? addGroundingFooter(text, sources) : text,
        grounded: !!sources.length,
        liveQuery: useGrounding,
        sources,
        model: usedModel,
      });

    } catch (err) {
      console.log("Gemini failed → switching to Claude");

      const claudeText = await callClaude(system, messages);

      return res.status(200).json({
        text: claudeText,
        grounded: false,
        liveQuery: false,
        sources: [],
        model: "claude",
      });
    }

  } catch (error) {
    return res.status(500).json({
      error: error.message || "Server error",
    });
  }
};
