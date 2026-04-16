const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent`;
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
  const candidate = data && data.candidates && data.candidates[0];
  const parts = candidate && candidate.content && candidate.content.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("")
    .trim();
}

function getLatestUserMessage(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message && message.role !== "assistant" && message.content) {
      return String(message.content);
    }
  }
  return "";
}

function shouldUseGrounding(messages, groundingMode) {
  if (groundingMode === true || groundingMode === "always") return true;
  if (groundingMode === false || groundingMode === "never") return false;

  return (Array.isArray(messages) ? messages : []).some(
    (message) =>
      message &&
      message.role !== "assistant" &&
      message.content &&
      LIVE_DATA_PATTERN.test(String(message.content)),
  );
}

function buildSystemInstruction(system) {
  return [system ? String(system).trim() : "", SERVER_ACCURACY_RULES]
    .filter(Boolean)
    .join("\n\n");
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getGroundingMetadata(data) {
  const candidate = data && data.candidates && data.candidates[0];
  return candidate && candidate.groundingMetadata ? candidate.groundingMetadata : null;
}

function extractGroundedSources(groundingMetadata) {
  const chunks = groundingMetadata && groundingMetadata.groundingChunks;
  if (!Array.isArray(chunks)) return [];

  const seen = new Set();
  const sources = [];

  chunks.forEach((chunk) => {
    const web = chunk && chunk.web;
    const uri = web && typeof web.uri === "string" ? web.uri.trim() : "";
    if (!/^https?:\/\//i.test(uri) || seen.has(uri)) return;

    seen.add(uri);
    sources.push({
      title:
        web && typeof web.title === "string" && web.title.trim()
          ? web.title.trim()
          : uri,
      uri,
    });
  });

  return sources;
}

function addGroundingFooter(text, sources) {
  if (!Array.isArray(sources) || !sources.length) return text;

  const sourceItems = sources
    .map(
      (source) =>
        `<li><a href="${escapeHtml(source.uri)}" target="_blank" rel="noopener noreferrer">${escapeHtml(
          source.title,
        )}</a></li>`,
    )
    .join("");

  return [
    text,
    '<div class="tbox">Live data verified using grounded web search. Use the linked sources for the latest official details.</div>',
    `<h3>Verified Sources</h3><ul>${sourceItems}</ul>`,
  ].join("");
}

function buildUngroundedLiveDataMessage() {
  return [
    '<div class="wbox">I could not verify that current information from live sources, so I am not going to guess.</div>',
    "<p>Please retry in a moment or confirm the latest details on the official payer, CMS, or source website.</p>",
  ].join("");
}

module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method !== "POST") {
    res.status(405).end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  if (!process.env.GEMINI_API_KEY) {
    res.status(500).end(JSON.stringify({ error: "Missing GEMINI_API_KEY on the server." }));
    return;
  }

  try {
    const { system, messages, groundingMode } = req.body || {};
    const useGrounding = shouldUseGrounding(messages, groundingMode);
    const response = await fetch(GEMINI_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": process.env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: buildSystemInstruction(system) }] },
        contents: toGeminiContents(messages),
        tools: useGrounding ? [{ google_search: {} }] : undefined,
        generationConfig: {
          temperature: useGrounding ? 0.15 : 0.4,
          maxOutputTokens: 1400,
        },
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      const message =
        (data && data.error && data.error.message) || "Gemini request failed.";
      res.status(response.status).end(JSON.stringify({ error: message }));
      return;
    }

    const text = extractText(data);
    if (!text) {
      res.status(502).end(JSON.stringify({ error: "Gemini returned an empty response." }));
      return;
    }

    const groundingMetadata = getGroundingMetadata(data);
    const sources = extractGroundedSources(groundingMetadata);

    if (useGrounding && !sources.length) {
      res
        .status(200)
        .end(
          JSON.stringify({
            text: buildUngroundedLiveDataMessage(),
            grounded: false,
            liveQuery: true,
            sources: [],
          }),
        );
      return;
    }

    res
      .status(200)
      .end(
        JSON.stringify({
          text: useGrounding ? addGroundingFooter(text, sources) : text,
          grounded: !!sources.length,
          liveQuery: useGrounding,
          sources,
        }),
      );
  } catch (error) {
    res
      .status(500)
      .end(JSON.stringify({ error: error && error.message ? error.message : "Unexpected server error." }));
  }
};
