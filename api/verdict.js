// verdict.js v1
// VERDICT ENGINE — Three-pass pipeline
//   1) DISCOVER  → Gemini + Google Search grounding to find canonical policy URL
//   2) FETCH     → server-side scrape of the policy page (fallback: grounded snippets)
//   3) ANALYZE   → Gemini (JSON-mode, no grounding) compares case against policy text
// Returns structured verdict: { verdict, confidence, criteria[], missing_documentation[], next_action }
// Inline citations [1][2] link to the source array.
//
// Matches chat.js patterns: PHI redaction, trusted-source allowlist, manual Claude backup, logger, cache.

const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";
const ANALYSIS_MODEL = process.env.GEMINI_ANALYSIS_MODEL || "gemini-2.5-flash";
const GEMINI_BASE   = "https://generativelanguage.googleapis.com/v1beta/models";
const CLAUDE_API_URL = "https://api.anthropic.com/v1/messages";

const VERDICT_CACHE_TTL_MS = 10 * 60 * 1000;   // verdicts cached only 10min (policies change)
const FETCH_TIMEOUT_MS     = 12000;
const PAGE_MAX_CHARS       = 12000;            // truncate policy text before sending to analysis
const DISCOVER_TIMEOUT_MS  = 30000;
const ANALYZE_TIMEOUT_MS   = 45000;

// ─── Logger ───────────────────────────────────────────────────────────────────
function log(level, msg, data = {}) {
  const entry = { level, ts: new Date().toISOString(), msg, ...data };
  level === "error" ? console.error(JSON.stringify(entry)) : console.log(JSON.stringify(entry));
}
const logger = {
  info:  (msg, d) => log("info",  msg, d),
  warn:  (msg, d) => log("warn",  msg, d),
  error: (msg, d) => log("error", msg, d),
  timer: (label) => { const t0 = Date.now(); return { end: (x={}) => log("info", label, { ms: Date.now()-t0, ...x }) }; }
};

// ─── Cache ────────────────────────────────────────────────────────────────────
const verdictCache = new Map();
function cacheKey(payload) {
  const k = [
    (payload.payer||"").toLowerCase(),
    (payload.denial_code||"").toLowerCase(),
    (payload.rarc_code||"").toLowerCase(),
    (payload.cpt||"").toLowerCase(),
    (payload.dx||"").toLowerCase(),
    ((payload.denial_letter_text||"").slice(0,200)).toLowerCase(),
    ((payload.steps_taken||"").slice(0,200)).toLowerCase()
  ].join("||");
  return k.trim();
}
function getCached(k){
  const e = verdictCache.get(k);
  if (!e) return null;
  if (Date.now() - e.cachedAt > VERDICT_CACHE_TTL_MS) { verdictCache.delete(k); return null; }
  return e;
}
function setCached(k, v){
  if (verdictCache.size >= 100) verdictCache.delete(verdictCache.keys().next().value);
  verdictCache.set(k, { ...v, cachedAt: Date.now() });
}

// ─── PHI redaction (same rules as chat.js) ────────────────────────────────────
function redactPHI(text) {
  if (!text) return text;
  return String(text)
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[SSN]")
    .replace(/\b\d{3}[-.\s]\d{3}[-.\s]?\d{4}\b/g, "[PHONE]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/ig, "[EMAIL]");
}

// ─── Trusted-source allowlist (same as chat.js, extended for policy bulletins) ─
const TRUSTED_HOSTS = [
  "cms.gov","cms.hhs.gov",
  "uhcprovider.com","uhc.com","unitedhealthcareonline.com",
  "availity.com",
  "aetna.com","aetnabetterhealth.com",
  "cigna.com","evernorth.com",
  "anthem.com",
  "bcbs.com","bcbsil.com","bcbstx.com","bcbsnc.com","bcbsm.com","bcbsfl.com",
  "humana.com",
  "molinahealthcare.com",
  "kaiserpermanente.org","kp.org",
  "ncci.cms.gov","medicareadvantage.cms.gov","medicaid.gov","federalregister.gov",
  // MAC contractors
  "novitas-solutions.com","cgsmedicare.com","wpsglobalhealth.com",
  "ngsmedicare.com","palmettogba.com","fcso.com","firstcoastoptions.com",
  // Coding / coverage references
  "ama-assn.org","aapc.com","codingahead.com",
  "localcoveragedeterminations.com"
];
function hostOf(url){ try { return new URL(url).hostname.replace(/^www\./,""); } catch { return ""; } }
function isTrusted(url){
  const h = hostOf(url);
  return !!h && TRUSTED_HOSTS.some(t => h === t || h.endsWith("." + t) || h.includes(t));
}

// ─── HTML → plain text (lightweight, no deps) ─────────────────────────────────
function htmlToText(html){
  if (!html) return "";
  return String(html)
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi,  " ")
    .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi,      " ")
    .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi," ")
    .replace(/<header[^>]*>[\s\S]*?<\/header>/gi," ")
    .replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|td|th|br)>/gi, "\n")
    .replace(/<br[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function withTimeout(promise, ms, label="op"){
  return Promise.race([
    promise,
    new Promise((_,rej)=>setTimeout(()=>rej(new Error(`Timeout: ${label} after ${ms}ms`)), ms))
  ]);
}

// ─── STEP 1: DISCOVER the canonical policy via Gemini grounded search ─────────
async function discoverPolicy(caseData) {
  const { payer, denial_code, rarc_code, cpt, dx } = caseData;
  const rarcClause = rarc_code ? ` and RARC remark code ${rarc_code}` : "";
  const query =
    `You are a senior payer-policy researcher. Find the EXACT clinical policy bulletin or medical coverage policy that ${payer} uses to adjudicate denials of CPT ${cpt} with denial code ${denial_code}${rarcClause} and diagnosis ${dx}.\n\n` +
    `Search the web. Return ONLY a JSON object with this exact shape:\n` +
    `{\n` +
    `  "policy_name": "string — e.g. 'Aetna CPB 0005: Septoplasty and Rhinoplasty'",\n` +
    `  "policy_url":  "string — direct URL to the policy bulletin",\n` +
    `  "policy_excerpt": "string — paste the medical-necessity criteria EXACTLY as they appear in the source, 400-1500 chars",\n` +
    `  "note": "string — any caveats (e.g. 'policy updated 2025-03')"\n` +
    `}\n\n` +
    `Rules:\n` +
    `- Prefer the payer's official .com domain, then CMS / MAC contractor pages.\n` +
    `- Do NOT guess. If you cannot find a specific bulletin number, set policy_name to "(not found)" and policy_url to "".\n` +
    `- Output JSON ONLY. No markdown fences, no commentary.`;

  const url = `${GEMINI_BASE}/${DEFAULT_MODEL}:generateContent`;
  const r = await withTimeout(fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: query }] }],
      tools: [{ googleSearch: {} }],
      generationConfig: { maxOutputTokens: 2000, temperature: 0.1 }
    })
  }), DISCOVER_TIMEOUT_MS, "discover");

  const data = await r.json();
  if (!r.ok) throw new Error(`DISCOVER ${r.status}: ${JSON.stringify(data).slice(0,200)}`);

  const text = data?.candidates?.[0]?.content?.parts?.map(p=>p.text||"").join("").trim() || "";
  const chunks = data?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
  const sources = [];
  const seen = new Set();
  chunks.forEach(c => {
    const uri = c?.web?.uri;
    const title = c?.web?.title || "";
    if (uri && !seen.has(uri)) {
      seen.add(uri);
      sources.push({ uri, title, index: sources.length + 1 });
    }
  });

  // Parse JSON from response (strip code fences if model added them)
  const clean = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/,"").trim();
  let parsed;
  try { parsed = JSON.parse(clean); }
  catch (e) {
    logger.warn("Discover JSON parse failed", { sample: clean.slice(0,200) });
    parsed = { policy_name: "(parse failed)", policy_url: "", policy_excerpt: clean.slice(0,1500), note: "" };
  }

  return {
    policy_name: parsed.policy_name || "(not found)",
    policy_url:  parsed.policy_url  || "",
    policy_excerpt: parsed.policy_excerpt || "",
    note: parsed.note || "",
    sources
  };
}

// ─── STEP 2: FETCH the actual policy page ─────────────────────────────────────
// Many payers block bots. We try once with a browser UA. On fail, return null.
async function fetchPolicyPage(url) {
  if (!url) return null;
  if (!isTrusted(url)) {
    logger.warn("Policy URL not in trusted allowlist", { host: hostOf(url) });
    // Still try — discover may have surfaced a valid policy on a host we just don't recognize.
    // But mark this for the consumer.
  }
  try {
    const r = await withTimeout(fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; PayerIQ-Pro/1.0; +https://payer-guidance.vercel.app)",
        "Accept": "text/html,application/xhtml+xml"
      },
      redirect: "follow"
    }), FETCH_TIMEOUT_MS, "fetch-policy");

    if (!r.ok) {
      logger.warn("Policy fetch non-200", { status: r.status, host: hostOf(url) });
      return null;
    }
    const html = await r.text();
    const txt = htmlToText(html);
    if (txt.length < 400) {
      logger.warn("Policy fetch too short — likely blocked", { len: txt.length, host: hostOf(url) });
      return null;
    }
    return txt.slice(0, PAGE_MAX_CHARS);
  } catch (e) {
    logger.warn("Policy fetch failed", { err: e.message, host: hostOf(url) });
    return null;
  }
}

// ─── STEP 3: ANALYZE — strict JSON verdict ────────────────────────────────────
const VERDICT_SCHEMA_PROMPT = `
You are a senior medical-billing appeals analyst. Return a strict JSON VERDICT comparing the case against the payer's policy.

OUTPUT JSON ONLY — this exact shape, nothing else:
{
  "verdict": "LIKELY_OVERTURN" | "LIKELY_UPHOLD" | "INSUFFICIENT_DOCS" | "UNCLEAR",
  "confidence": <integer 0-100>,
  "summary": "<2-3 sentence plain-English verdict for an AR specialist>",
  "criteria": [
    {
      "name": "<short criterion name>",
      "status": "MET" | "NOT_MET" | "UNCLEAR",
      "source_quote": "<EXACT text copied from SOURCE_TEXT — do not paraphrase. 1-2 sentences.>",
      "source_idx": <integer — 1-based index into the sources array>,
      "user_evidence": "<what the user supplied that does or doesn't meet this. Empty string if nothing.>"
    }
  ],
  "missing_documentation": ["<specific doc needed>", "..."],
  "next_action": "<one paragraph: exactly what the AR specialist should do next>",
  "policy_freshness_warning": "<empty string, OR a warning if the policy text appears outdated/stale>"
}

STRICT RULES — VIOLATING ANY OF THESE = INVALID OUTPUT:
1. Every "source_quote" MUST be a verbatim substring of SOURCE_TEXT below. Do not paraphrase, summarize, or fabricate quotes.
2. If SOURCE_TEXT does not contain a criterion, you cannot include it. Use status "UNCLEAR" and source_quote "".
3. "source_idx" must reference an actual entry in the SOURCES list. Index 0 means "no specific source"; otherwise 1-based.
4. Be conservative on confidence:
   - LIKELY_OVERTURN with confidence ≥ 70 requires ≥2 criteria MET with explicit source quotes.
   - LIKELY_UPHOLD with confidence ≥ 70 requires ≥1 criterion clearly NOT_MET with source quote.
   - INSUFFICIENT_DOCS: case is missing key documentation user could provide.
   - UNCLEAR: policy text not specific enough to render verdict.
5. Never invent CPT/ICD-10 codes, phone numbers, fax numbers, or payer IDs.
6. "summary" is for a human AR specialist — direct, actionable, no fluff.
7. Output PURE JSON. No code fences. No prose before or after.
`.trim();

async function analyzeVerdict({ caseData, policy, sources }) {
  // Build SOURCES list (numbered) and SOURCE_TEXT block
  const sourcesList = sources.map(s => `[${s.index}] ${s.title || s.uri} — ${s.uri}`).join("\n");
  const sourceText = policy.full_text
    ? `POLICY TEXT (fetched from ${policy.policy_url}, retrieved ${new Date().toISOString().slice(0,10)}):\n\n${policy.full_text}`
    : `POLICY EXCERPT (could not fetch full page; using grounded search excerpt):\n\n${policy.policy_excerpt || "(none)"}`;

  const userBlock =
    `CASE DETAILS:\n` +
    `- Payer: ${caseData.payer}\n` +
    `- CARC Denial Code: ${caseData.denial_code}\n` +
    (caseData.rarc_code ? `- RARC Remark Code: ${caseData.rarc_code}\n` : "") +
    `- CPT Code(s): ${caseData.cpt}\n` +
    `- Diagnosis Code(s): ${caseData.dx}\n` +
    `- What denial letter says: ${caseData.denial_letter_text || "(not provided)"}\n` +
    `- Steps already taken: ${caseData.steps_taken || "(none)"}\n` +
    `- Balance: $${caseData.balance || "(not provided)"}\n` +
    `- Days since denial: ${caseData.days_since_denial || "(not provided)"}\n\n` +
    `POLICY IDENTIFIED: ${policy.policy_name}\n` +
    `${policy.note ? "Note: " + policy.note + "\n" : ""}` +
    `\nSOURCES:\n${sourcesList || "(none)"}\n\n` +
    `${sourceText}\n\n` +
    `Render the verdict JSON now.`;

  const url = `${GEMINI_BASE}/${ANALYSIS_MODEL}:generateContent`;
  const r = await withTimeout(fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: VERDICT_SCHEMA_PROMPT }] },
      contents: [{ role: "user", parts: [{ text: userBlock }] }],
      generationConfig: {
        maxOutputTokens: 3500,
        temperature: 0.1,
        responseMimeType: "application/json"
      }
    })
  }), ANALYZE_TIMEOUT_MS, "analyze");

  const data = await r.json();
  if (!r.ok) throw new Error(`ANALYZE ${r.status}: ${JSON.stringify(data).slice(0,200)}`);

  const text = data?.candidates?.[0]?.content?.parts?.map(p=>p.text||"").join("").trim() || "";
  if (!text) throw new Error("ANALYZE_EMPTY: model returned no content");

  let verdict;
  try { verdict = JSON.parse(text); }
  catch (e) {
    // Last-ditch: try to extract first {...} block
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) throw new Error("ANALYZE_BAD_JSON: " + text.slice(0,200));
    verdict = JSON.parse(m[0]);
  }

  return validateVerdict(verdict, sources);
}

// ─── Validate verdict shape & citations ───────────────────────────────────────
function validateVerdict(v, sources) {
  if (!v || typeof v !== "object") throw new Error("ANALYZE_BAD_SHAPE: not an object");
  const allowed = new Set(["LIKELY_OVERTURN","LIKELY_UPHOLD","INSUFFICIENT_DOCS","UNCLEAR"]);
  if (!allowed.has(v.verdict)) v.verdict = "UNCLEAR";
  v.confidence = Math.max(0, Math.min(100, parseInt(v.confidence, 10) || 0));
  v.summary = String(v.summary || "");
  v.criteria = Array.isArray(v.criteria) ? v.criteria : [];
  v.missing_documentation = Array.isArray(v.missing_documentation) ? v.missing_documentation : [];
  v.next_action = String(v.next_action || "");
  v.policy_freshness_warning = String(v.policy_freshness_warning || "");

  // Clamp citations to the actual sources array
  v.criteria = v.criteria.map(c => {
    const idx = parseInt(c.source_idx, 10);
    const validIdx = (idx > 0 && idx <= sources.length) ? idx : 0;
    return {
      name: String(c.name || "Unnamed criterion"),
      status: ["MET","NOT_MET","UNCLEAR"].includes(c.status) ? c.status : "UNCLEAR",
      source_quote: String(c.source_quote || ""),
      source_idx: validIdx,
      user_evidence: String(c.user_evidence || "")
    };
  });
  return v;
}

// ─── Claude backup path (manual only) ─────────────────────────────────────────
async function callClaudeBackup(caseData) {
  const query =
    `Research the ${caseData.payer} medical coverage policy for CPT ${caseData.cpt} denied with ${caseData.denial_code}${caseData.rarc_code ? " / RARC "+caseData.rarc_code : ""} (Dx ${caseData.dx}).\n` +
    `Then render this VERDICT JSON (PURE JSON, no fences):\n\n${VERDICT_SCHEMA_PROMPT}\n\n` +
    `CASE: payer=${caseData.payer}, denial=${caseData.denial_code}, cpt=${caseData.cpt}, dx=${caseData.dx}, ` +
    `letter="${(caseData.denial_letter_text||"").slice(0,400)}", steps="${(caseData.steps_taken||"").slice(0,400)}", ` +
    `balance=${caseData.balance||""}, days_since_denial=${caseData.days_since_denial||""}.\n\n` +
    `Use web_search to retrieve the policy. Cite every criterion with the source URL via 1-based source_idx.`;

  const r = await fetch(CLAUDE_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "web-search-2025-03-05"
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-20250514",
      max_tokens: 4000,
      messages: [{ role: "user", content: query }],
      tools: [{ type: "web_search_20250305", name: "web_search" }]
    })
  });

  if (!r.ok) throw new Error(`Claude ${r.status}: ${await r.text()}`);
  const data = await r.json();
  const text = (data.content||[]).filter(b=>b.type==="text").map(b=>b.text||"").join("").trim();

  // Pull search-result URLs as sources
  const sources = [];
  const seen = new Set();
  let i = 1;
  (data.content||[]).filter(b=>b.type==="tool_result").forEach(b => {
    try {
      const parsed = typeof b.content==="string" ? JSON.parse(b.content) : b.content;
      (parsed?.results||[]).forEach(res => {
        if (res.url && !seen.has(res.url)) {
          seen.add(res.url);
          sources.push({ uri: res.url, title: res.title || res.url, index: i++ });
        }
      });
    } catch {}
  });

  // Parse verdict JSON from Claude's response
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("Claude backup: no JSON found");
  const verdict = validateVerdict(JSON.parse(m[0]), sources);

  return { verdict, sources, model: "claude" };
}

// ─── Main handler ─────────────────────────────────────────────────────────────
module.exports = async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const body = req.body || {};
    const useBackup = !!body.useBackup;

    // Required fields
    const caseData = {
      payer:              String(body.payer || "").trim(),
      denial_code:        String(body.denial_code || "").trim(),
      rarc_code:          String(body.rarc_code || "").trim(),
      cpt:                String(body.cpt || "").trim(),
      dx:                 String(body.dx || "").trim(),
      denial_letter_text: redactPHI(body.denial_letter_text || ""),
      steps_taken:        redactPHI(body.steps_taken || ""),
      balance:            body.balance || "",
      days_since_denial:  body.days_since_denial || ""
    };
    if (!caseData.payer || !caseData.denial_code || !caseData.cpt) {
      return res.status(400).json({ error: "payer, denial_code, and cpt are required" });
    }

    // Cache check (skip on backup so user always gets a fresh second opinion)
    const ck = cacheKey(caseData);
    if (!useBackup) {
      const cached = getCached(ck);
      if (cached) {
        logger.info("Verdict cache hit", { payer: caseData.payer });
        return res.status(200).json({ ...cached, fromCache: true });
      }
    }

    // ── Backup path ────────────────────────────────────────────────────────
    if (useBackup) {
      logger.info("Verdict via Claude backup", { payer: caseData.payer });
      const t = logger.timer("verdict_claude");
      try {
        const { verdict, sources, model } = await callClaudeBackup(caseData);
        t.end({ payer: caseData.payer, sources: sources.length });
        const result = {
          verdict,
          sources,
          policy: { policy_name: "(via Claude web_search)", policy_url: "", retrieved_at: new Date().toISOString() },
          model,
          retrieved: sources.length > 0
        };
        return res.status(200).json(result);
      } catch (err) {
        t.end({ error: err.message });
        logger.error("Verdict Claude failed", { error: err.message });
        return res.status(503).json({ error: "Backup AI unavailable. Please try again.", retryable: true });
      }
    }

    // ── Primary path: Gemini three-pass ────────────────────────────────────
    const t = logger.timer("verdict_gemini");
    try {
      // 1) DISCOVER
      const t1 = logger.timer("verdict_discover");
      const discovery = await discoverPolicy(caseData);
      t1.end({ found: !!discovery.policy_url, sources: discovery.sources.length });

      if (discovery.sources.length === 0) {
        return res.status(503).json({
          error: "Could not locate a payer policy via grounded search. Please retry, or use Backup AI.",
          retryable: true,
          canUseBackup: true,
          noSources: true
        });
      }

      // 2) FETCH (best-effort — fall back to grounded excerpt)
      const t2 = logger.timer("verdict_fetch");
      const fullText = await fetchPolicyPage(discovery.policy_url);
      t2.end({ fetched: !!fullText, chars: fullText ? fullText.length : 0 });

      const policy = {
        policy_name: discovery.policy_name,
        policy_url:  discovery.policy_url,
        policy_excerpt: discovery.policy_excerpt,
        note: discovery.note,
        full_text: fullText,
        retrieved_at: new Date().toISOString()
      };

      // 3) ANALYZE
      const t3 = logger.timer("verdict_analyze");
      const verdict = await analyzeVerdict({
        caseData,
        policy,
        sources: discovery.sources
      });
      t3.end({ verdict: verdict.verdict, confidence: verdict.confidence });

      t.end({ payer: caseData.payer, model: "gemini" });

      const result = {
        verdict,
        sources: discovery.sources,
        policy: {
          policy_name: policy.policy_name,
          policy_url:  policy.policy_url,
          retrieved_at: policy.retrieved_at,
          page_fetched: !!fullText
        },
        model: "gemini",
        retrieved: true
      };
      setCached(ck, result);
      return res.status(200).json(result);

    } catch (err) {
      t.end({ error: err.message });
      logger.warn("Verdict pipeline failed", { error: err.message });
      return res.status(503).json({
        error: "Verdict engine temporarily unavailable. Please retry, or use Backup AI.",
        retryable: true,
        canUseBackup: true
      });
    }

  } catch (err) {
    logger.error("Verdict fatal error", { error: err.message });
    return res.status(500).json({ error: err.message });
  }
};
