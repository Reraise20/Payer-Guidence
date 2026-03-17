// 1. Updated Model to Flash-Lite for higher quota limits
const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_MODEL}:generateContent`;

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
    const { system, messages } = req.body || {};
    
    // 2. Added a simple fetch with the API Key
    const response = await fetch(GEMINI_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": process.env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        systemInstruction: system ? { parts: [{ text: String(system) }] } : undefined,
        contents: toGeminiContents(messages),
        generationConfig: {
          temperature: 0.4,
          maxOutputTokens: 1400,
        },
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      const message = (data && data.error && data.error.message) || "Gemini request failed.";
      
      // 3. Handle the 429 Quota error specifically
      if (response.status === 429) {
        return res.status(429).json({ 
          error: "Payer Guidance is currently busy. Please wait 30 seconds and try again.",
          retryAfter: 30 
        });
      }

      res.status(response.status).end(JSON.stringify({ error: message }));
      return;
    }

    const text = extractText(data);
    if (!text) {
      res.status(502).end(JSON.stringify({ error: "Gemini returned an empty response." }));
      return;
    }

    res.status(200).end(JSON.stringify({ text }));
  } catch (error) {
    res.status(500).end(JSON.stringify({ error: error?.message || "Unexpected server error." }));
  }
};
