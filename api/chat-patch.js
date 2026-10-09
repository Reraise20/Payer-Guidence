// ════════════════════════════════════════════════════════════════════════════
// PATCH FOR api/chat.js — grounded JSON mode
//
// THE BUG: "fishbone" was moved out of ANALYTICAL_MODULES so it runs grounded.
// But callGeminiGrounded() prepends GROUNDED_RULES, which instructs the model to
//   • end every factual claim with an inline [1][2] marker
//   • write "⚠️ Verify directly with [Payer] — could not confirm..." when unsure
//   • "say so clearly and tell the user to check the payer portal" on no results
// while runFishbone()'s prompt demands PURE JSON, no prose, no fences.
//
// Those instructions are in direct conflict. When the citation rules win, Gemini
// emits prose around (or instead of) the JSON object, parseFishboneJSON() returns
// null, and the user sees "Could not parse fishbone JSON from AI response."
//
// THE FIX: a third rules variant for modules that are grounded AND must return
// JSON. Same anti-fabrication posture, but citations live INSIDE string fields
// and nothing may appear outside the JSON object.
//
// THREE EDITS. Apply in order.
// ════════════════════════════════════════════════════════════════════════════


// ─── EDIT 1 ─────────────────────────────────────────────────────────────────
// ADD this block immediately AFTER the existing `buildAnalyticalSystem()`
// function definition in chat.js.

// Modules that are fact-dependent (need live grounding) but must return strict
// JSON rather than prose+citations.
const JSON_GROUNDED_MODULES = new Set(["fishbone"]);

// For GROUNDED modules that must return STRICT JSON — same accuracy posture as
// GROUNDED_RULES, but citations go inside string values, never as loose prose.
const GROUNDED_JSON_RULES = `
STRICT ACCURACY AND OUTPUT RULES — YOU MUST FOLLOW THESE:

OUTPUT FORMAT (overrides any conflicting instruction):
1. Return ONE valid JSON object and NOTHING else. No markdown code fences, no \`\`\`json, no explanation before it, no commentary after it. Your entire response must begin with { and end with }.
2. Do NOT emit bare citation markers like [1] or [2] as standalone text. If you cite a source, put it INSIDE a string value in parentheses, e.g. "detail": "Payer bundles 45385 with 45378 under NCCI column 1/2 (cms.gov)."
3. Do NOT add extra top-level keys beyond the schema you were given.
4. All strings must be valid JSON: escape internal double quotes, no literal newlines inside a string value.

ACCURACY (applies inside the JSON values):
5. Base payer policies, NCCI edits, timely filing limits and denial-code meanings on what you actually retrieved from search. Do not fill gaps from memory.
6. If you could NOT verify something, say so inside the relevant string value — e.g. "detail": "Could not confirm current policy from live sources; verify at the payer portal before acting." Never invent a specific limit, deadline, phone number, payer ID, portal URL or policy number.
7. Never fabricate CPT, HCPCS, ICD-10, CARC or RARC codes. Only reference codes supplied by the user or confirmed in your search results.
8. For Medicare/Medicaid cite CMS.gov; for commercial payers cite the official payer site or Availity — as an inline domain inside the string, per rule 2.
9. Verified, current, specific content beats generic filler. But accuracy outranks specificity: a flagged uncertainty is correct, a confident guess is not.
`.trim();

function buildGroundedJsonSystem(system) {
  return [system||"", GROUNDED_JSON_RULES].join("\n\n");
}


// ─── EDIT 2 ─────────────────────────────────────────────────────────────────
// REPLACE the whole `callGeminiGrounded` function with this version.
// Only two things changed: the systemInstruction now picks its rules by module,
// and citation validation is skipped for JSON modules (markers legitimately
// don't appear as loose text there).

async function callGeminiGrounded(system, messages, mod) {
  // Fishbone, appeal, enroll, and rvu all produce large structured output
  const maxOutputTokens = (mod === "fishbone" || mod === "appeal" || mod === "enroll" || mod === "rvu") ? 5000 : 3000;

  // Grounded + JSON-returning modules get rules that don't fight the schema
  const isJsonMode = JSON_GROUNDED_MODULES.has(mod);
  const sysPrompt = isJsonMode ? buildGroundedJsonSystem(system) : buildGroundedSystem(system);

  // NOTE: deliberately NOT setting generationConfig.responseMimeType here —
  // Gemini rejects JSON mime mode when the googleSearch tool is attached.
  // The prompt rules above are what enforce the JSON shape.
  const r = await withTimeout(fetch(GEMINI_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: sysPrompt }] },
      contents: toGeminiContents(messages),
      tools: [{ googleSearch: {} }],
      generationConfig: { maxOutputTokens }
    })
  }), 55000);

  const data = await r.json();
  if (!r.ok) throw new Error(`Gemini ${r.status}: ${JSON.stringify(data).slice(0,200)}`);

  const text = extractText(data);
  if (!text) throw new Error("Gemini returned empty response");

  // Truncation guard: a cut-off JSON object fails to parse on the client with
  // the same error as a prose response, which makes the real cause invisible.
  if (isJsonMode) {
    const finish = data?.candidates?.[0]?.finishReason;
    if (finish && finish !== "STOP") {
      throw new Error(`TRUNCATED: model stopped early (${finish}) before completing the JSON. Please retry.`);
    }
  }

  const sources = extractSources(data);
  // STRICT GROUNDING: if zero sources returned for a fact-dependent module,
  // we cannot trust the response — tell the user to retry rather than show
  // potentially hallucinated payer data
  if (sources.length === 0) {
    throw new Error("NO_SOURCES: Gemini could not verify this query with live search results. Please retry.");
  }

  // Inline-marker validation only applies to prose modules
  if (!isJsonMode && !validateCitations(text, sources)) {
    throw new Error("INVALID_CITATIONS");
  }

  return { text, sources, grounded: true };
}


// ─── EDIT 3 ─────────────────────────────────────────────────────────────────
// In `callClaude`, the backup path has the same conflict — it picks between
// analytical and grounded rules only. REPLACE the `sysPrompt` line:
//
//   OLD:
//     const sysPrompt = isAnalytical ? buildAnalyticalSystem(system) : buildGroundedSystem(system);
//
//   NEW:
     const sysPrompt = isAnalytical
       ? buildAnalyticalSystem(system)
       : (JSON_GROUNDED_MODULES.has(mod) ? buildGroundedJsonSystem(system) : buildGroundedSystem(system));
//
// Without this, clicking "Try Backup AI" on a failed fishbone hands Claude the
// prose-citation rules and reproduces the exact parse failure you were retrying.
