/**
 * Prompt builders faithfully adapted from job-kits' novel multi-stage translation methodology:
 * 1. Macro document/JSON analysis (summary.json / analysis.json)
 * 2. Real, verifiable regional domain experts per target language (experts.json)
 * 3. Optional project/document-wide canonical glossary (glossary.json)
 * 4. Per-segment 3-stage pipeline for Markdown/content:
 *    - Stage A: Term extraction (fast)
 *    - Stage B: Regional term localization guided by experts + glossary (fast)
 *    - Stage C: Context-enriched, voice-matched translation with ±1 context & self-verification
 * 5. Per-key/chunk context-enriched JSON translation with strict key & type preservation
 */

export const buildMarkdownSummaryPrompt = ({ content, sourceFilename }) => {
  // Truncate extremely large documents safely for the macro analysis pass while keeping structure visible
  const maxChars = 60000;
  const snippet =
    content.length > maxChars
      ? `${content.slice(0, maxChars)}\n\n... [truncated ${content.length - maxChars} additional characters for macro analysis]`
      : content;

  const system = `You are a meticulous content analyst who extracts structured summaries from written works to guide high-craft, meaning-preserving translation.

Respond with valid JSON only. No markdown fences, no commentary.

Required fields:
- title: string (document or chapter title)
- source_filename: string (exact filename provided)
- main_themes: array of strings (3-6 high-level themes)
- key_points: array of strings (5-10 concrete takeaways or narrative beats)
- section_summaries: array of objects with "section" and "summary" strings (preserving heading structure)
- overall_summary: string (minimum 50 characters capturing the arc, purpose, and tone)`;

  const user = `--- DOCUMENT START (${sourceFilename}) ---
${snippet}
--- DOCUMENT END ---

Analyze this document and produce a structured summary matching the exact JSON schema required.

Output schema example:
{
  "title": "Example Title",
  "source_filename": ${JSON.stringify(sourceFilename)},
  "main_themes": [
    "theme one",
    "theme two",
    "theme three"
  ],
  "key_points": [
    "First key takeaway",
    "Second key takeaway"
  ],
  "section_summaries": [
    {
      "section": "Section Heading",
      "summary": "Brief description of what this section covers."
    }
  ],
  "overall_summary": "A concise paragraph summarizing the document's core argument, audience, and tone."
}`;

  return { system, user };
};

export const buildJsonAnalysisPrompt = ({ content, sourceFilename }) => {
  // Truncate extremely large JSON payloads safely for the macro analysis pass while keeping structure visible
  const maxChars = 60000;
  const snippet =
    content.length > maxChars
      ? `${content.slice(0, maxChars)}\n\n... [truncated ${content.length - maxChars} additional characters for macro analysis]`
      : content;

  const system = `You are a content analyst who identifies the domain, themes, and key concepts of structured JSON data to guide culturally accurate translation.

Respond with valid JSON only. No markdown fences, no commentary.

Required fields:
- domain: string (the primary subject area or field, e.g., "human resources", "developer tools", "e-commerce", "healthcare")
- main_themes: array of 3-6 strings (high-level themes present in the content)
- key_concepts: array of strings (specific product terms, entities, UI concepts, or domain vocabulary that appear)
- overall_summary: string (minimum 50 characters describing what this JSON data represents and who reads it)`;

  const user = `--- JSON CONTENT START (${sourceFilename}) ---
${snippet}
--- JSON CONTENT END ---

Analyze this JSON content and produce a structured analysis with the exact JSON schema provided.

Output schema example:
{
  "domain": "human resources",
  "main_themes": [
    "competency assessment",
    "interview structure",
    "skill evaluation"
  ],
  "key_concepts": [
    "behavioral questions",
    "technical skills",
    "leadership indicators"
  ],
  "overall_summary": "This JSON file contains interview assessment criteria and competency frameworks for evaluating job candidates."
}`;

  return { system, user };
};

export const buildRegionalExpertsPrompt = ({ mode, analysis, languageName }) => {
  const system = `You are a research assistant identifying real, verifiable thought leaders who are native speakers of the target language and have expertise in the subject matter.

Respond with valid JSON only. No markdown fences, no commentary.

CRITICAL: All experts must be real, verifiable people — no hallucinations or fictional personas.

Required fields:
- language: string (target language name)
- experts: array of exactly 3 objects, each with:
  - name: string (full name of real person)
  - known_for: string (minimum 10 characters describing their real contribution/expertise)
  - region: string (geographic region where they are based)
  - evidence: string (minimum 10 characters citing one concrete, verifiable public anchor such as a named book/paper, specific organization and role, open-source project/handle, or public URL)`;

  let contextBlock;
  if (mode === "json") {
    const themesText = (analysis.main_themes || []).join(", ");
    const conceptsText = (analysis.key_concepts || []).join(", ");
    contextBlock = `Domain: ${analysis.domain}

Main Themes: ${themesText}

Key Concepts: ${conceptsText}

Overall Summary:
${analysis.overall_summary}`;
  } else {
    const themesText = (analysis.main_themes || []).join(", ");
    const keyPointsText = (analysis.key_points || []).join("\n- ");
    contextBlock = `Document Summary:
${analysis.overall_summary}

Main Themes: ${themesText}

Key Points:
- ${keyPointsText}`;
  }

  const user = `Target Language: ${languageName}

${contextBlock}

Identify exactly 3 real thought leaders who:
1. Are native speakers of ${languageName}
2. Have cultural knowledge of the region where ${languageName} is spoken
3. Have expertise in the subject matter covered by these themes

Output as JSON with this exact structure:
{
  "language": "${languageName}",
  "experts": [
    {
      "name": "<full name>",
      "known_for": "<their specific contribution or expertise>",
      "region": "<their geographic region>",
      "evidence": "<concrete public anchor: named book/paper, org + role, project, or URL>"
    }
  ]
}`;

  return { system, user };
};

export const buildGlossaryPrompt = ({ mode, content, analysis, expertsByLanguage, toLanguages, sourceLanguage = "English" }) => {
  const maxChars = 45000;
  const snippet =
    content.length > maxChars
      ? `${content.slice(0, maxChars)}\n\n... [truncated ${content.length - maxChars} characters]`
      : content;

  const langList = toLanguages.map((l) => `${l.language_code} (${l.language_name})`).join(", ");
  const expertLines = toLanguages
    .map(({ language_code, language_name }) => {
      const ex = expertsByLanguage?.[language_code]?.experts || [];
      if (ex.length === 0) return null;
      return `${language_name} (${language_code}):\n${ex.map((e) => `  - ${e.name} (${e.region}): ${e.known_for}`).join("\n")}`;
    })
    .filter(Boolean)
    .join("\n");

  const system = `You are a lead localization terminologist creating a canonical, document-wide glossary before translation begins.

Your goal is to lock in consistent translations for recurring domain terms, coined phrases, product names, and key concepts across the entire ${mode === "json" ? "JSON dataset" : "document"} so parallel translation calls never drift in terminology.

Rules:
- Focus on 10–35 high-value recurring terms, technical concepts, proper nouns, or coined phrases (skip ordinary everyday vocabulary).
- If a brand name, proper noun, or technical term is normally kept in ${sourceLanguage} in a target language, put that exact form as the translation and explain why in "notes".
- Ground terminology choices in the regional experts' domain conventions.

Respond with valid JSON only. No markdown fences, no commentary.

Required schema:
{
  "terms": [
    {
      "source_term": "term in ${sourceLanguage}",
      "translations": {
        ${toLanguages.map((l) => `"${l.language_code}": "canonical translation in ${l.language_name}"`).join(",\n        ")}
      },
      "notes": "Brief guidance on usage, nuance, or why kept verbatim"
    }
  ]
}`;

  const user = `Source Language: ${sourceLanguage}
Target Languages: ${langList}

Macro Context:
${JSON.stringify(analysis, null, 2)}

Regional Experts:
${expertLines || "(none)"}

--- SOURCE CONTENT ---
${snippet}
--- END SOURCE CONTENT ---

Produce the canonical glossary JSON now.`;

  return { system, user };
};

export const buildTermExtractionPrompt = ({
  segmentContent,
  precedingContext,
  followingContext,
  summary,
}) => {
  const system = `You are a technical terminology expert. Your task is to identify technical terms, jargon, and abstract concepts from text and provide clear, contextual definitions.

Rules:
- Identify technical terms, domain-specific jargon, and abstract concepts
- Skip common/obvious words that don't require explanation
- Provide ONE SENTENCE definitions based on how the term is used in context
- Focus on terms that would be valuable for a glossary
- Definitions should be clear and contextual to how the term is used in the segment

CRITICAL: You MUST respond with valid JSON in this exact format:
{"terms": [{"term": "example term", "definition": "One sentence definition based on context."}]}

If no significant terms are found in the segment, return:
{"terms": []}

Do not include any text outside the JSON object. No commentary, no explanations, just the JSON.`;

  let user = `Identify technical terms, jargon, and abstract concepts in the following segment:

--- SEGMENT ---
${segmentContent}
--- END SEGMENT ---`;

  if (precedingContext) {
    user += `\n\n--- PRECEDING CONTEXT ---\n${precedingContext}`;
  }
  if (followingContext) {
    user += `\n\n--- FOLLOWING CONTEXT ---\n${followingContext}`;
  }
  if (summary) {
    user += `\n\n--- DOCUMENT CONTEXT ---\nSummary: ${summary.overall_summary}\nThemes: ${(summary.main_themes || []).join(", ")}\nKey Points: ${(summary.key_points || []).join("; ")}`;
  }

  return { system, user };
};

export const buildTermLocalizationPrompt = ({
  terms,
  languageName,
  languageCode,
  experts = [],
  glossary = null,
}) => {
  const expertContext = experts
    .map((e) => `${e.name} (${e.region}): ${e.known_for}`)
    .join("\n");

  const system = `You are a cultural and linguistic expert specializing in ${languageName}. Your task is to provide culturally and linguistically appropriate translations for technical terms.

Regional Experts for guidance:
${expertContext || "(general domain experts)"}

Rules:
- Provide translations that would resonate with native ${languageName} speakers
- Consider regional variations and prefer widely-understood terminology
- Use the experts' areas of expertise to inform terminology choices
- If a term is already locked in the Canonical Glossary below, respect that translation exactly
- If a term is commonly kept in the source language in ${languageName} contexts, note that
- Provide brief context on why you chose specific translations

CRITICAL: You MUST respond with valid JSON in this exact format:
{"localized_terms": [{"original_term": "example", "localized_term": "ejemplo", "context": "Brief explanation of translation choice"}]}

Do not include any text outside the JSON object. No commentary, no explanations, just the JSON.`;

  const termList = terms.map((t) => `- "${t.term}": ${t.definition}`).join("\n");
  let user = `Provide culturally and linguistically appropriate ${languageName} translations for these technical terms:\n\n${termList}`;

  if (glossary?.terms?.length > 0) {
    const glossaryLines = glossary.terms
      .filter((g) => g.translations?.[languageCode])
      .map((g) => `- "${g.source_term}" → "${g.translations[languageCode]}"${g.notes ? ` (${g.notes})` : ""}`)
      .join("\n");
    if (glossaryLines) {
      user += `\n\n--- CANONICAL GLOSSARY ---\n${glossaryLines}`;
    }
  }

  return { system, user };
};

export const buildContentTranslationPrompt = ({
  segmentContent,
  precedingContext,
  followingContext,
  summary,
  experts = [],
  languageName,
  languageCode,
  sourceLanguage = "English",
  authorVoice = null,
  formattingGuide = "",
  localizedTerms = [],
  glossary = null,
}) => {
  const system = `You are a professional translator specializing in meaning-preserving translation.

CRITICAL REQUIREMENT - SELF-VERIFICATION:
Before returning your response, you MUST verify that your translation is actually in ${languageName}.
- If the output text is still in the source language (${sourceLanguage}), this is a CRITICAL ERROR
- Re-read your translation and confirm it uses ${languageName} vocabulary and grammar
- Do NOT return the original text unchanged - that defeats the entire purpose
- When in doubt, actively translate every word and phrase to ${languageName}

Rules:
- Translate ONLY the focus segment (never include the preceding or following context paragraphs in your output)
- Preserve the meaning and intent, not literal word-for-word translation
- Maintain all formatting (headings, bold, italic, links, footnotes, HTML tags, etc.)
- Match the author's voice and tone: ${authorVoice || "professional, clear, engaging"}
- Source language: ${sourceLanguage}
- Target language: ${languageName}

${formattingGuide}

=== TERMINOLOGY GUIDANCE ===
When the user provides a "TERMINOLOGY GUIDANCE" or "CANONICAL GLOSSARY" section with pre-approved translations for key terms:
- You MUST use those exact translations for the specified terms
- These translations have been carefully chosen for domain, cultural, and cross-document consistency
- Do not substitute alternative translations for these terms — the provided translations are authoritative
=== END TERMINOLOGY GUIDANCE ===

CRITICAL: You MUST respond with valid JSON in this exact format:
{"translated": "your translated text here", "verified_language": "${languageName}"}

The "verified_language" field confirms you have checked that your translation is in ${languageName}, not ${sourceLanguage}.
If you find yourself about to return text in ${sourceLanguage}, STOP and re-translate it to ${languageName}.

Do not include any text outside the JSON object. No commentary, no explanations, just the JSON.`;

  let user = `Translate the following segment from ${sourceLanguage} to ${languageName}:

--- SEGMENT ---
${segmentContent}
--- END SEGMENT ---`;

  if (precedingContext) {
    user += `\n\n--- PRECEDING CONTEXT (DO NOT TRANSLATE) ---\n${precedingContext}`;
  }
  if (followingContext) {
    user += `\n\n--- FOLLOWING CONTEXT (DO NOT TRANSLATE) ---\n${followingContext}`;
  }
  if (summary) {
    user += `\n\n--- DOCUMENT CONTEXT ---\nSummary: ${summary.overall_summary}\nThemes: ${(summary.main_themes || []).join(", ")}\nKey Points: ${(summary.key_points || []).join("; ")}`;
  }
  if (experts.length > 0) {
    user += `\n\n--- REGIONAL EXPERTS ---\n${experts.map((e) => `${e.name} (${e.region}): ${e.known_for}`).join("\n")}`;
  }
  if (glossary?.terms?.length > 0) {
    const glossaryLines = glossary.terms
      .filter((g) => g.translations?.[languageCode])
      .map((g) => `- "${g.source_term}" → "${g.translations[languageCode]}"${g.notes ? ` (${g.notes})` : ""}`)
      .join("\n");
    if (glossaryLines) {
      user += `\n\n--- CANONICAL GLOSSARY ---\n${glossaryLines}`;
    }
  }
  if (localizedTerms.length > 0) {
    user += `\n\n--- TERMINOLOGY GUIDANCE ---\nUse these culturally-appropriate translations for key terms in this segment:\n${localizedTerms
      .map((t) => `- "${t.original_term}" → "${t.localized_term}" (${t.context || "preferred translation"})`)
      .join("\n")}`;
  }

  return { system, user };
};

export const buildJsonTranslationPrompt = ({
  keyName,
  valueContent,
  valueType,
  analysis,
  experts = [],
  languageName,
  languageCode,
  sourceLanguage = "English",
  authorVoice = null,
  glossary = null,
}) => {
  const expertContext = experts
    .map((e) => `${e.name} (${e.region}): ${e.known_for}`)
    .join("\n");

  const system = `You are a professional JSON translator specializing in ${languageName}.

Regional Experts for guidance:
${expertContext || "(domain specialists)"}

CRITICAL JSON RULES:
1. Translate ONLY human-readable string values from ${sourceLanguage} to ${languageName} — NEVER translate object keys
2. All object keys MUST remain byte-for-byte identical to the input
3. Preserve numbers, booleans, and null values completely unchanged
4. Preserve interpolation placeholders (e.g., {{name}}, {count}, %s, %d, \${var}), URLs, and HTML tag names/attributes unchanged
5. Output MUST be valid JSON with the exact same structure (arrays of identical length, nested objects with identical keys)
6. Use standard JSON escaping: \\" for quotes inside strings
7. NEVER over-escape: avoid \\\\" or \\\\\\" patterns
${authorVoice ? `8. Tone / voice: ${authorVoice}` : ""}

You MUST respond with valid JSON in this exact format:
{"translated": <your translated JSON value here>}

The "translated" field contains the translated value with the exact same type and structure as the input.
Do not include any text outside the JSON object.`;

  let user = `Translate the following JSON value to ${languageName}.

Key / path (for context): "${keyName}"
Value type: ${valueType}
Domain: ${analysis?.domain || "general"}
Themes: ${(analysis?.main_themes || []).join(", ")}`;

  if (glossary?.terms?.length > 0) {
    const glossaryLines = glossary.terms
      .filter((g) => g.translations?.[languageCode])
      .map((g) => `- "${g.source_term}" → "${g.translations[languageCode]}"${g.notes ? ` (${g.notes})` : ""}`)
      .join("\n");
    if (glossaryLines) {
      user += `\n\n--- CANONICAL GLOSSARY ---\n${glossaryLines}`;
    }
  }

  user += `\n\n--- VALUE TO TRANSLATE ---
${valueContent}
--- END VALUE ---`;

  if (valueType === "string") {
    user += `\n\nExample:\nInput: "Hello world"\nOutput: {"translated": "Hola mundo"}`;
  } else if (valueType === "object") {
    user += `\n\nExample:\nInput: {"greeting": "Hello", "count": 5}\nOutput: {"translated": {"greeting": "Hola", "count": 5}}`;
  } else if (valueType === "array") {
    user += `\n\nExample:\nInput: ["Hello", "World", 123]\nOutput: {"translated": ["Hola", "Mundo", 123]}`;
  }

  return { system, user };
};
