import { readFile } from "node:fs/promises";
import path from "node:path";
import { GATE_MAX_CONSECUTIVE_FAILURES, STEPS_BY_MODE } from "./constants.mjs";
import {
  buildOutputFilename,
  fileExists,
  hasOverEscaping,
  nowIso,
  readJsonFile,
  writeJsonAtomic,
} from "./fs-utils.mjs";
import { dbPathFor, getJobStats, getMeta, openWorkdirDB } from "./db.mjs";
import {
  analysisFilenameFor,
  artifactsDirFor,
  loadRun,
  runnerError,
} from "./runner.mjs";
import {
  validateExperts,
  validateGlossary,
  validateJsonAnalysis,
  validateMarkdownSummary,
} from "./schemas.mjs";
import { compareJsonStructure } from "./splitters/json.mjs";
import { segmentMarkdown } from "./splitters/markdown.mjs";
import {
  compareJsonPlaceholders,
  compareMultiset,
  comparePandocTypstMarkers,
  comparePlaceholders,
  hasSubstantialJsonProse,
} from "./validation.mjs";

const normalizeLF = (text) => String(text ?? "").replace(/\r\n/g, "\n");

const checkDbCompleteness = async ({ workDir, mode, expectedLanguageCodes }) => {
  const dbPath = dbPathFor(workDir);
  if (!(await fileExists(dbPath))) {
    return {
      name: "db-completeness",
      ok: false,
      findings: [{ kind: "missing-db", message: "translation.db does not exist" }],
    };
  }
  const db = await openWorkdirDB(workDir, { readonly: true });
  try {
    const stats = getJobStats(db, mode, expectedLanguageCodes);
    const isEmptySource = mode === "markdown" && getMeta(db, "empty_source") === "1";
    const findings = [];
    if (!stats.initialized || (stats.total === 0 && !isEmptySource)) {
      findings.push({ kind: "empty-db", message: "No jobs enqueued in translation.db" });
    }
    const incomplete = stats.total - stats.complete;
    if (incomplete > 0) {
      findings.push({
        kind: "incomplete-jobs",
        incomplete,
        pending: stats.pending,
        processing: stats.processing,
        failed: stats.failed,
        total: stats.total,
      });
    }
    for (const code of expectedLanguageCodes) {
      const count = stats.byLanguage[code] ?? 0;
      if (count < stats.total) {
        findings.push({
          kind: "missing-language-results",
          language_code: code,
          expected: stats.total,
          actual: count,
        });
      }
    }
    return { name: "db-completeness", ok: findings.length === 0, findings, stats };
  } finally {
    db.close();
  }
};

const checkJsonPreservation = async ({ workDir, config }) => {
  const artifactsDir = artifactsDirFor(workDir);
  const sourcePath = path.join(artifactsDir, config.source_filename);
  const findings = [];

  let sourceData;
  let sourceSerialized;
  try {
    sourceData = await readJsonFile(sourcePath);
    sourceSerialized = JSON.stringify(sourceData);
  } catch (err) {
    return {
      name: "json-preservation",
      ok: false,
      findings: [
        {
          kind: "invalid-source-json",
          file: config.source_filename,
          message: err.message,
        },
      ],
    };
  }

  const sourceAlreadyHasOverEscape = hasOverEscaping(sourceSerialized);
  const sourceHasProse = hasSubstantialJsonProse(sourceData);
  const fromLangNorm = String(config.from_language || "").trim().toLowerCase();

  for (const { language_code, language_name } of config.to_languages) {
    const filename = buildOutputFilename(config.source_filename, language_code);
    const outPath = path.join(artifactsDir, filename);
    if (!(await fileExists(outPath))) {
      findings.push({ kind: "missing-output", file: filename });
      continue;
    }
    const raw = await readFile(outPath, "utf8");
    if (!sourceAlreadyHasOverEscape && hasOverEscaping(raw)) {
      findings.push({ kind: "over-escaped", file: filename });
    }
    let translated;
    try {
      translated = JSON.parse(raw);
    } catch (err) {
      findings.push({ kind: "invalid-json", file: filename, message: err.message });
      continue;
    }

    const structural = compareJsonStructure(sourceData, translated);
    for (const f of structural) {
      findings.push({ file: filename, ...f });
    }

    const placeholders = compareJsonPlaceholders(sourceData, translated);
    for (const f of placeholders) {
      findings.push({ file: filename, ...f });
    }

    const dstLangNorm = String(language_name || "").trim().toLowerCase();
    if (
      sourceHasProse &&
      fromLangNorm !== dstLangNorm &&
      JSON.stringify(translated) === sourceSerialized
    ) {
      findings.push({
        kind: "untranslated-output",
        file: filename,
        message: "Translated JSON is structurally and textually identical to source",
      });
    }
  }

  return { name: "json-preservation", ok: findings.length === 0, findings };
};

const extractFootnoteRefs = (text) =>
  [...normalizeLF(text).matchAll(/\[\^[^\]]+\](?!:)/g)].map((m) => m[0]).sort();

const extractFootnoteDefs = (text) =>
  [...normalizeLF(text).matchAll(/(\[\^[^\]]+\]):/g)].map((m) => m[1]).sort();

const extractUrls = (text) =>
  [...normalizeLF(text).matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]).sort();

const stripNonProseMarkdownBlocks = (rawText) => {
  const segments = segmentMarkdown(rawText);
  return segments
    .filter((s) => s.type !== "frontmatter" && s.type !== "code_block")
    .map((s) => s.content)
    .join("\n\n");
};

const checkMarkdownPreservation = async ({ workDir, config }) => {
  const artifactsDir = artifactsDirFor(workDir);
  const sourcePath = path.join(artifactsDir, config.source_filename);
  const findings = [];

  let sourceRaw;
  try {
    sourceRaw = await readFile(sourcePath, "utf8");
  } catch (err) {
    return {
      name: "markdown-preservation",
      ok: false,
      findings: [{ kind: "missing-source", file: config.source_filename, message: err.message }],
    };
  }

  const sourceNorm = normalizeLF(sourceRaw);
  const sourceSegments = segmentMarkdown(sourceRaw);
  const sourcePassthrough = sourceSegments.filter(
    (s) => s.passthrough && s.content.trim().length > 0
  );
  const sourceFootnoteRefs = extractFootnoteRefs(sourceNorm);
  const sourceFootnoteDefs = extractFootnoteDefs(sourceNorm);
  const sourceUrls = extractUrls(sourceNorm);
  const sourceProseForPlaceholders = stripNonProseMarkdownBlocks(sourceNorm);
  const hasTranslatable = sourceSegments.some((s) => !s.passthrough);
  const fromLangNorm = String(config.from_language || "").trim().toLowerCase();

  for (const { language_code, language_name } of config.to_languages) {
    const filename = buildOutputFilename(config.source_filename, language_code);
    const outPath = path.join(artifactsDir, filename);
    if (!(await fileExists(outPath))) {
      findings.push({ kind: "missing-output", file: filename });
      continue;
    }
    const translatedRaw = await readFile(outPath, "utf8");
    const translatedNorm = normalizeLF(translatedRaw);

    if (sourceNorm.trim().length > 0 && translatedNorm.trim().length === 0) {
      findings.push({ kind: "empty-output", file: filename });
      continue;
    }

    const dstLangNorm = String(language_name || "").trim().toLowerCase();
    if (
      hasTranslatable &&
      fromLangNorm !== dstLangNorm &&
      translatedNorm.trim() === sourceNorm.trim()
    ) {
      findings.push({
        kind: "untranslated-output",
        file: filename,
        message: "Translated markdown is byte-identical to source",
      });
    }

    // Verify every non-empty passthrough block (frontmatter, code_block, image, directive) survived verbatim
    for (const block of sourcePassthrough) {
      if (!translatedNorm.includes(block.content)) {
        findings.push({
          kind: block.type === "code_block" ? "code-block-modified" : "passthrough-block-modified",
          file: filename,
          segment_index: block.index,
          segment_type: block.type,
        });
      }
    }

    // Verify footnote references survived (with multiplicity)
    const dstFootnoteRefs = extractFootnoteRefs(translatedNorm);
    const fnRefCmp = compareMultiset(sourceFootnoteRefs, dstFootnoteRefs);
    for (const ref of fnRefCmp.missing) {
      findings.push({ kind: "missing-footnote-ref", file: filename, ref });
    }

    // Verify footnote definitions survived (with multiplicity)
    const dstFootnoteDefs = extractFootnoteDefs(translatedNorm);
    const fnDefCmp = compareMultiset(sourceFootnoteDefs, dstFootnoteDefs);
    for (const def of fnDefCmp.missing) {
      findings.push({ kind: "missing-footnote-def", file: filename, ref: def });
    }

    // Verify markdown link/image URLs survived (with multiplicity)
    const dstUrls = extractUrls(translatedNorm);
    const urlCmp = compareMultiset(sourceUrls, dstUrls);
    for (const url of urlCmp.missing) {
      findings.push({ kind: "missing-link-url", file: filename, url });
    }

    // Verify interpolation placeholders survived across translatable prose
    const translatedProseForPlaceholders = stripNonProseMarkdownBlocks(translatedNorm);
    const phCmp = comparePlaceholders(
      sourceProseForPlaceholders,
      translatedProseForPlaceholders
    );
    if (!phCmp.ok) {
      findings.push({
        kind: "placeholder-mismatch",
        file: filename,
        missing: phCmp.missing,
        extra: phCmp.extra,
      });
    }

    // Pandoc/Typst structural marker verification when preset === "pandoc-typst"
    if (config.format_preset === "pandoc-typst") {
      findings.push(...comparePandocTypstMarkers(sourceNorm, translatedNorm, filename));
    }
  }

  return { name: "markdown-preservation", ok: findings.length === 0, findings };
};

const evaluateStep = async ({ workDir, config, step }) => {
  const artifactsDir = artifactsDirFor(workDir);
  const expectedCodes = config.to_languages.map((l) => l.language_code);
  const errors = [];
  const missingArtifacts = [];
  const checks = [];

  if (step === "analyze") {
    const filename = analysisFilenameFor(config.mode);
    const p = path.join(artifactsDir, filename);
    if (!(await fileExists(p))) {
      missingArtifacts.push(filename);
    } else {
      try {
        const data = await readJsonFile(p);
        const v =
          config.mode === "json"
            ? validateJsonAnalysis(data)
            : validateMarkdownSummary(data);
        if (!v.ok) errors.push({ artifact: filename, errors: v.errors });
      } catch (err) {
        errors.push({ artifact: filename, errors: [err.message] });
      }
    }
  } else if (step === "experts") {
    const p = path.join(artifactsDir, "experts.json");
    if (!(await fileExists(p))) {
      missingArtifacts.push("experts.json");
    } else {
      try {
        const data = await readJsonFile(p);
        const v = validateExperts(data, expectedCodes);
        checks.push({
          name: "experts-contract",
          ok: v.ok,
          findings: v.errors.map((m) => ({ message: m })),
        });
        if (!v.ok) errors.push({ artifact: "experts.json", errors: v.errors });
      } catch (err) {
        errors.push({ artifact: "experts.json", errors: [err.message] });
      }
    }
  } else if (step === "glossary") {
    const p = path.join(artifactsDir, "glossary.json");
    if (!(await fileExists(p))) {
      missingArtifacts.push("glossary.json");
    } else {
      try {
        const data = await readJsonFile(p);
        const v = validateGlossary(data, expectedCodes);
        if (!v.ok) errors.push({ artifact: "glossary.json", errors: v.errors });
      } catch (err) {
        errors.push({ artifact: "glossary.json", errors: [err.message] });
      }
    }
  } else if (step === "prepare") {
    const dbPath = dbPathFor(workDir);
    if (!(await fileExists(dbPath))) {
      missingArtifacts.push("translation.db");
    } else {
      const db = await openWorkdirDB(workDir, { readonly: true });
      try {
        const stats = getJobStats(db, config.mode, expectedCodes);
        const isEmptySource =
          config.mode === "markdown" && getMeta(db, "empty_source") === "1";
        const ok = stats.initialized && (stats.total > 0 || isEmptySource);
        checks.push({
          name: "db-prepared",
          ok,
          findings: ok ? [] : [{ kind: "empty-queue", message: "No jobs enqueued" }],
          stats,
        });
      } finally {
        db.close();
      }
    }
  } else if (step === "translate") {
    const dbCheck = await checkDbCompleteness({
      workDir,
      mode: config.mode,
      expectedLanguageCodes: expectedCodes,
    });
    checks.push(dbCheck);
  } else if (step === "assemble") {
    const dbCheck = await checkDbCompleteness({
      workDir,
      mode: config.mode,
      expectedLanguageCodes: expectedCodes,
    });
    checks.push(dbCheck);

    const expertsPath = path.join(artifactsDir, "experts.json");
    if (await fileExists(expertsPath)) {
      try {
        const expertsData = await readJsonFile(expertsPath);
        const ev = validateExperts(expertsData, expectedCodes);
        checks.push({
          name: "experts-contract",
          ok: ev.ok,
          findings: ev.errors.map((m) => ({ message: m })),
        });
      } catch (err) {
        checks.push({
          name: "experts-contract",
          ok: false,
          findings: [{ kind: "invalid-json", message: err.message }],
        });
        errors.push({ artifact: "experts.json", errors: [err.message] });
      }
    } else {
      missingArtifacts.push("experts.json");
    }

    const presCheck =
      config.mode === "json"
        ? await checkJsonPreservation({ workDir, config })
        : await checkMarkdownPreservation({ workDir, config });
    checks.push(presCheck);
  }

  const checksPassed = checks.every((c) => c.ok !== false);
  const ok = missingArtifacts.length === 0 && errors.length === 0 && checksPassed;
  return { ok, errors, missingArtifacts, checks };
};

/**
 * Read-only full verification of a translation run without mutating status.json.
 * Checks analysis artifact, experts contract, optional glossary (if present),
 * SQLite completeness, and full JSON/Markdown preservation (including placeholders & Pandoc/Typst markers).
 */
export const verifyRun = async (workDir) => {
  const { workDir: resolved, config } = await loadRun(workDir);
  const artifactsDir = artifactsDirFor(resolved);
  const expectedCodes = config.to_languages.map((l) => l.language_code);

  const assembleEval = await evaluateStep({
    workDir: resolved,
    config,
    step: "assemble",
  });
  const errors = [...assembleEval.errors];
  const missingArtifacts = [...assembleEval.missingArtifacts];
  const checks = [...assembleEval.checks];

  // Also verify analysis artifact
  const analysisEval = await evaluateStep({
    workDir: resolved,
    config,
    step: "analyze",
  });
  errors.push(...analysisEval.errors);
  missingArtifacts.push(...analysisEval.missingArtifacts);

  // Verify glossary if present
  const glossaryPath = path.join(artifactsDir, "glossary.json");
  if (await fileExists(glossaryPath)) {
    try {
      const glossaryData = await readJsonFile(glossaryPath);
      const gv = validateGlossary(glossaryData, expectedCodes);
      checks.push({
        name: "glossary-contract",
        ok: gv.ok,
        findings: gv.errors.map((m) => ({ message: m })),
      });
      if (!gv.ok) errors.push({ artifact: "glossary.json", errors: gv.errors });
    } catch (err) {
      checks.push({
        name: "glossary-contract",
        ok: false,
        findings: [{ kind: "invalid-json", message: err.message }],
      });
      errors.push({ artifact: "glossary.json", errors: [err.message] });
    }
  }

  const checksPassed = checks.every((c) => c.ok !== false);
  const ok = missingArtifacts.length === 0 && errors.length === 0 && checksPassed;

  return {
    ok,
    mode: config.mode,
    workDir: resolved,
    missingArtifacts,
    errors,
    checks,
  };
};

/**
 * Gate a single step and atomically update status.json (sole writer of task state).
 * Enforces 3-strike lockout unless `force: true` is passed.
 */
export const gateStep = async (workDir, step, { force = false } = {}) => {
  const { workDir: resolved, config, status } = await loadRun(workDir);
  const validSteps = STEPS_BY_MODE[config.mode];
  if (!validSteps.includes(step)) {
    throw runnerError(
      "unknown-step",
      `Unknown step '${step}' for mode '${config.mode}'; expected one of: ${validSteps.join(", ")}`
    );
  }

  const entry = status.tasks[step];
  if (!entry) {
    throw runnerError("step-not-in-status", `Step '${step}' missing from status.json`);
  }

  if (entry.state === "failed" && !force) {
    return {
      ok: false,
      step,
      mode: config.mode,
      state: "failed",
      attempts: entry.attempts,
      consecutiveFailures: entry.consecutiveFailures,
      reason: "task-failed-locked",
      message: `Step '${step}' is locked after ${GATE_MAX_CONSECUTIVE_FAILURES} consecutive failures. Fix the issue and re-run with --force.`,
    };
  }

  if ((entry.state === "done" || entry.state === "skipped") && !force) {
    return {
      ok: true,
      step,
      mode: config.mode,
      state: entry.state,
      idempotent: true,
    };
  }

  const result = await evaluateStep({ workDir: resolved, config, step });
  entry.attempts += 1;
  entry.lastGateExit = result.ok ? 0 : 1;
  entry.updatedAt = nowIso();

  if (result.ok) {
    entry.state = "done";
    entry.consecutiveFailures = 0;
  } else {
    entry.consecutiveFailures += 1;
    entry.state =
      entry.consecutiveFailures >= GATE_MAX_CONSECUTIVE_FAILURES ? "failed" : "pending";
  }

  await writeJsonAtomic(path.join(resolved, "status.json"), status);

  return {
    ok: result.ok,
    step,
    mode: config.mode,
    state: entry.state,
    attempts: entry.attempts,
    consecutiveFailures: entry.consecutiveFailures,
    reason: result.ok ? undefined : "validation-failed",
    errors: result.errors,
    missingArtifacts: result.missingArtifacts,
    checks: result.checks,
  };
};
