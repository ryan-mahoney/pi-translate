/**
 * Shared validation helpers for translation quality, placeholder preservation,
 * language self-verification, and Pandoc/Typst marker fidelity.
 */

const normalizeText = (value) => String(value ?? "").replace(/\r\n/g, "\n");

/**
 * Verify that an LLM/worker-reported `verified_language` matches the target language
 * and is NOT the source language (unless source and target are identical).
 */
export const isVerifiedLanguageMatch = (
  verifiedLanguage,
  { language_code, language_name, from_language = "English" } = {}
) => {
  if (typeof verifiedLanguage !== "string" || !verifiedLanguage.trim()) {
    return false;
  }
  const v = verifiedLanguage.trim().toLowerCase();
  const targetName = String(language_name || "").trim().toLowerCase();
  const targetCode = String(language_code || "").trim().toLowerCase();
  const sourceName = String(from_language || "").trim().toLowerCase();

  // Never accept the source language when translating to a different target language
  if (sourceName && targetName && sourceName !== targetName && v === sourceName) {
    return false;
  }
  if (v === targetName || (targetCode && v === targetCode)) {
    return true;
  }
  // Accept close regional/variant forms like "Spanish (Latin America)", "Chinese" for "Simplified Chinese", or "es-MX"
  if (targetName && v.length >= 4 && (v.includes(targetName) || targetName.includes(v))) {
    return true;
  }
  if (targetCode && v.startsWith(`${targetCode}-`)) {
    return true;
  }
  return false;
};

/**
 * Strip non-prose syntax (code, URLs, Typst markers, HTML tags, footnotes, placeholders)
 * to estimate whether a text contains meaningful natural-language prose.
 */
export const extractProseWords = (text) => {
  const cleaned = normalizeText(text)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/^[ \t]*(?:import|export)\s+[^\n]*$/gm, " ")
    .replace(/`#index\[[^\]]+\]`\{=typst\}/g, " ")
    .replace(/`[^`]*`\{=typst\}/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/https?:\/\/[^\s)>"']+/g, " ")
    .replace(/\[\^[^\]]+\]:?/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\{\{\s*[a-zA-Z_][a-zA-Z0-9_.-]*\s*\}\}/g, " ")
    .replace(/\$\{[a-zA-Z_][a-zA-Z0-9_.-]*\}/g, " ")
    .replace(/\{[a-zA-Z0-9_][a-zA-Z0-9_.-]*\}/g, " ")
    .replace(/\{[^}\n]+\}/g, " ");
  return cleaned.match(/\p{L}+/gu) || [];
};

/**
 * Guard against returning source-language prose verbatim when translating to a different language.
 * Short labels, proper nouns, acronyms, or code-heavy strings (< 5 words or < 20 letters) are spared.
 */
export const looksUntranslatedProse = (
  sourceText,
  translatedText,
  { fromLanguage = "English", targetLanguageName = "" } = {}
) => {
  const srcLang = String(fromLanguage || "").trim().toLowerCase();
  const dstLang = String(targetLanguageName || "").trim().toLowerCase();
  if (srcLang && dstLang && srcLang === dstLang) return false;

  const srcNorm = normalizeText(sourceText).trim();
  const dstNorm = normalizeText(translatedText).trim();
  if (!srcNorm || srcNorm !== dstNorm) return false;

  const words = extractProseWords(srcNorm);
  const alphaCount = words.reduce((acc, w) => acc + w.length, 0);
  return words.length >= 5 && alphaCount >= 20;
};

/**
 * Extract interpolation placeholders (`{{var}}`, `${var}`, `{count}`, `%s`, `%d`, `%1$s`, `%.2f`, `%(name)s`)
 * while avoiding false positives on URL percent-encoding (`%2F`), percentages (`50% off`), and Pandoc `{=typst}`/`{#id}`.
 */
export const extractPlaceholders = (text) => {
  const str = String(text ?? "");
  if (!str) return [];

  const tokens = [];

  // Mask percent-encoded octets inside URLs (e.g. %2F, %20) so they never look like printf specifiers
  const printfSafe = str.replace(/https?:\/\/[^\s)>"']+/g, (url) =>
    url.replace(/%[0-9a-fA-F]{2}/g, "__URLENC__")
  );

  const curlyMatches = [
    ...str.matchAll(/\{\{\s*[a-zA-Z_][a-zA-Z0-9_.-]*\s*\}\}/g),
    ...str.matchAll(/\$\{[a-zA-Z_][a-zA-Z0-9_.-]*\}/g),
    ...str.matchAll(/(?<![{$])\{[a-zA-Z0-9_][a-zA-Z0-9_.-]*\}(?!\})/g),
  ];
  for (const m of curlyMatches) {
    tokens.push(m[0]);
  }

  const printfMatches = [
    ...printfSafe.matchAll(
      /(?<![\w%])%(?:\([a-zA-Z_]\w*\)|[1-9]\d*\$)?(?:\d+)?(?:\.\d+)?[sdifuxXoeg](?![a-zA-Z0-9_])/g
    ),
  ];
  for (const m of printfMatches) {
    tokens.push(m[0]);
  }

  return tokens.sort();
};

/**
 * Compare two token multisets (allowing reordering, catching drops or additions/renames).
 */
export const compareMultiset = (expectedTokens, actualTokens) => {
  const expectedCounts = new Map();
  const actualCounts = new Map();

  for (const t of expectedTokens) {
    expectedCounts.set(t, (expectedCounts.get(t) || 0) + 1);
  }
  for (const t of actualTokens) {
    actualCounts.set(t, (actualCounts.get(t) || 0) + 1);
  }

  const missing = [];
  for (const [token, count] of expectedCounts.entries()) {
    const have = actualCounts.get(token) || 0;
    for (let i = have; i < count; i += 1) missing.push(token);
  }

  const extra = [];
  for (const [token, count] of actualCounts.entries()) {
    const want = expectedCounts.get(token) || 0;
    for (let i = want; i < count; i += 1) extra.push(token);
  }

  return { ok: missing.length === 0 && extra.length === 0, missing, extra };
};

export const comparePlaceholders = (sourceText, translatedText) => {
  const srcTokens = extractPlaceholders(sourceText);
  const dstTokens = extractPlaceholders(translatedText);
  if (srcTokens.length === 0 && dstTokens.length === 0) {
    return { ok: true, missing: [], extra: [] };
  }
  return compareMultiset(srcTokens, dstTokens);
};

/**
 * Recursively compare placeholders across every matching string leaf in two structurally-equal JSON values.
 */
export const compareJsonPlaceholders = (source, translated, pathPrefix = "$") => {
  const findings = [];
  if (typeof source === "string" && typeof translated === "string") {
    const cmp = comparePlaceholders(source, translated);
    if (!cmp.ok) {
      findings.push({
        kind: "placeholder-mismatch",
        path: pathPrefix,
        missing: cmp.missing,
        extra: cmp.extra,
      });
    }
    return findings;
  }

  if (Array.isArray(source) && Array.isArray(translated)) {
    const len = Math.min(source.length, translated.length);
    for (let i = 0; i < len; i += 1) {
      findings.push(
        ...compareJsonPlaceholders(source[i], translated[i], `${pathPrefix}[${i}]`)
      );
    }
    return findings;
  }

  if (
    source !== null &&
    typeof source === "object" &&
    !Array.isArray(source) &&
    translated !== null &&
    typeof translated === "object" &&
    !Array.isArray(translated)
  ) {
    for (const key of Object.keys(source)) {
      if (Object.prototype.hasOwnProperty.call(translated, key)) {
        const keyPath = /^[a-zA-Z_$][a-zA-Z0-9_$-]*$/.test(key)
          ? `${pathPrefix}.${key}`
          : `${pathPrefix}[${JSON.stringify(key)}]`;
        findings.push(
          ...compareJsonPlaceholders(source[key], translated[key], keyPath)
        );
      }
    }
  }

  return findings;
};

/**
 * Check whether a JSON value contains enough natural-language prose that an
 * identical byte-for-byte translation to a different language indicates an untranslated file.
 */
export const hasSubstantialJsonProse = (value) => {
  let totalWords = 0;
  let totalAlpha = 0;

  const walk = (v) => {
    if (typeof v === "string") {
      const words = extractProseWords(v);
      totalWords += words.length;
      totalAlpha += words.reduce((acc, w) => acc + w.length, 0);
      return;
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    if (v !== null && typeof v === "object") {
      for (const key of Object.keys(v)) walk(v[key]);
    }
  };

  walk(value);
  return totalWords >= 5 && totalAlpha >= 20;
};

/**
 * Extract Pandoc/Typst markers from a document for preset === "pandoc-typst" verification.
 */
export const extractPandocTypstMarkers = (rawText) => {
  const text = normalizeText(rawText);
  const lines = text.split("\n");

  const indexMarkerCount = (text.match(/`#index\[[^\]]+\]`\{=typst\}/g) || []).length;
  const typstRawTagCount = (text.match(/\{=typst\}/g) || []).length;

  // Fenced div opening and closing markers (ignoring lines inside fenced code blocks)
  const divOpens = [];
  let divCloseCount = 0;
  let inFence = false;
  let fenceChar = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (!inFence) {
      const bt = line.match(/^(\s*)(`{3,})([^`]*)$/);
      const ti = !bt ? line.match(/^(\s*)(~{3,})(.*)$/) : null;
      const fm = bt || ti;
      if (fm) {
        inFence = true;
        fenceChar = fm[2][0];
        fenceLen = fm[2].length;
        continue;
      }
      const openDiv = line.match(/^\s*(:{3,}\s*\S.*)$/);
      if (openDiv) {
        divOpens.push(openDiv[1].trim());
        continue;
      }
      if (/^\s*:{3,}\s*$/.test(line)) {
        divCloseCount += 1;
      }
    } else {
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  // Raw Typst fenced blocks (including those nested inside Pandoc callouts)
  const rawTypstBlocks = [
    ...text.matchAll(/^[ \t]*`{3,}\{=typst\}[ \t]*\n[\s\S]*?\n[ \t]*`{3,}[ \t]*$/gm),
  ]
    .map((m) => m[0].trim())
    .sort();

  // Pandoc cross-reference IDs like {#fig-outcome}, {#sec-intro}, {#tbl-1}
  const pandocIds = [...text.matchAll(/\{#[a-zA-Z0-9_:-]+[^}\n]*\}/g)]
    .map((m) => m[0])
    .sort();

  // Inline HTML <span ...> tags and closing </span> count
  const spanOpens = [...text.matchAll(/<span\b[^>]*>/gi)]
    .map((m) => m[0])
    .sort();
  const spanCloseCount = (text.match(/<\/span>/gi) || []).length;

  return {
    indexMarkerCount,
    typstRawTagCount,
    divOpens: divOpens.sort(),
    divCloseCount,
    rawTypstBlocks,
    pandocIds,
    spanOpens,
    spanCloseCount,
  };
};

export const comparePandocTypstMarkers = (sourceRaw, translatedRaw, filename) => {
  const src = extractPandocTypstMarkers(sourceRaw);
  const dst = extractPandocTypstMarkers(translatedRaw);
  const findings = [];

  if (src.indexMarkerCount !== dst.indexMarkerCount) {
    findings.push({
      kind: "pandoc-index-marker-mismatch",
      file: filename,
      expected: src.indexMarkerCount,
      actual: dst.indexMarkerCount,
    });
  }

  if (src.typstRawTagCount !== dst.typstRawTagCount) {
    findings.push({
      kind: "typst-marker-mismatch",
      file: filename,
      expected: src.typstRawTagCount,
      actual: dst.typstRawTagCount,
    });
  }

  const divOpenCmp = compareMultiset(src.divOpens, dst.divOpens);
  if (!divOpenCmp.ok) {
    findings.push({
      kind: "pandoc-div-open-mismatch",
      file: filename,
      missing: divOpenCmp.missing,
      extra: divOpenCmp.extra,
    });
  }

  if (src.divCloseCount !== dst.divCloseCount) {
    findings.push({
      kind: "pandoc-div-close-mismatch",
      file: filename,
      expected: src.divCloseCount,
      actual: dst.divCloseCount,
    });
  }

  const rawTypstCmp = compareMultiset(src.rawTypstBlocks, dst.rawTypstBlocks);
  if (!rawTypstCmp.ok) {
    findings.push({
      kind: "typst-raw-block-mismatch",
      file: filename,
      missing: rawTypstCmp.missing,
      extra: rawTypstCmp.extra,
    });
  }

  const idCmp = compareMultiset(src.pandocIds, dst.pandocIds);
  if (!idCmp.ok) {
    findings.push({
      kind: "pandoc-id-mismatch",
      file: filename,
      missing: idCmp.missing,
      extra: idCmp.extra,
    });
  }

  const spanCmp = compareMultiset(src.spanOpens, dst.spanOpens);
  if (!spanCmp.ok || src.spanCloseCount !== dst.spanCloseCount) {
    findings.push({
      kind: "html-span-mismatch",
      file: filename,
      missingOpens: spanCmp.missing,
      extraOpens: spanCmp.extra,
      expectedCloses: src.spanCloseCount,
      actualCloses: dst.spanCloseCount,
    });
  }

  return findings;
};
