import { readFile } from "node:fs/promises";
import path from "node:path";
import { GATE_MAX_CONSECUTIVE_FAILURES, STEPS_BY_MODE } from "./constants.mjs";
import {
  buildOutputFilename,
  fileExists,
  nowIso,
  readJsonFile,
  writeJsonAtomic,
} from "./fs-utils.mjs";
import { dbPathFor, getJobStats, openWorkdirDB } from "./db.mjs";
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
    const findings = [];
    if (!stats.initialized || stats.total === 0) {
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
  const sourceData = await readJsonFile(sourcePath);
  const findings = [];

  for (const { language_code } of config.to_languages) {
    const filename = buildOutputFilename(config.source_filename, language_code);
    const outPath = path.join(artifactsDir, filename);
    if (!(await fileExists(outPath))) {
      findings.push({ kind: "missing-output", file: filename });
      continue;
    }
    const raw = await readFile(outPath, "utf8");
    if (raw.includes('\\\\\\"')) {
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
  }

  return { name: "json-preservation", ok: findings.length === 0, findings };
};

const extractFootnoteRefs = (text) =>
  [...text.matchAll(/\[\^[^\]]+\](?!:)/g)].map((m) => m[0]).sort();

const extractUrls = (text) =>
  [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]).sort();

const checkMarkdownPreservation = async ({ workDir, config }) => {
  const artifactsDir = artifactsDirFor(workDir);
  const sourcePath = path.join(artifactsDir, config.source_filename);
  const sourceRaw = await readFile(sourcePath, "utf8");
  const sourceSegments = segmentMarkdown(sourceRaw);
  const sourceCodeBlocks = sourceSegments.filter((s) => s.type === "code_block");
  const sourceFootnotes = extractFootnoteRefs(sourceRaw);
  const sourceUrls = extractUrls(sourceRaw);
  const hasTranslatable = sourceSegments.some((s) => !s.passthrough);
  const findings = [];

  for (const { language_code } of config.to_languages) {
    const filename = buildOutputFilename(config.source_filename, language_code);
    const outPath = path.join(artifactsDir, filename);
    if (!(await fileExists(outPath))) {
      findings.push({ kind: "missing-output", file: filename });
      continue;
    }
    const translatedRaw = await readFile(outPath, "utf8");
    if (translatedRaw.trim().length === 0) {
      findings.push({ kind: "empty-output", file: filename });
      continue;
    }
    if (hasTranslatable && translatedRaw.trim() === sourceRaw.trim()) {
      findings.push({
        kind: "untranslated-output",
        file: filename,
        message: "Translated markdown is byte-identical to source",
      });
    }

    // Verify every passthrough code block survived verbatim
    for (const block of sourceCodeBlocks) {
      if (!translatedRaw.includes(block.content)) {
        findings.push({
          kind: "code-block-modified",
          file: filename,
          segment_index: block.index,
        });
      }
    }

    // Verify footnote references survived
    const dstFootnotes = extractFootnoteRefs(translatedRaw);
    for (const ref of sourceFootnotes) {
      if (!dstFootnotes.includes(ref)) {
        findings.push({ kind: "missing-footnote-ref", file: filename, ref });
      }
    }

    // Verify markdown link URLs survived
    const dstUrls = extractUrls(translatedRaw);
    for (const url of sourceUrls) {
      if (!dstUrls.includes(url)) {
        findings.push({ kind: "missing-link-url", file: filename, url });
      }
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
        const ok = stats.initialized && stats.total > 0;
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
      const expertsData = await readJsonFile(expertsPath);
      const ev = validateExperts(expertsData, expectedCodes);
      checks.push({
        name: "experts-contract",
        ok: ev.ok,
        findings: ev.errors.map((m) => ({ message: m })),
      });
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
