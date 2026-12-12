import { copyFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_MAX_CHUNK_BYTES,
  DEFAULT_MAX_RETRIES,
  DETERMINISTIC_STEPS,
  MODES,
  STEPS_BY_MODE,
} from "./constants.mjs";
import {
  buildOutputFilename,
  detectModeFromFilename,
  dirExists,
  fileExists,
  hasOverEscaping,
  isPlainObject,
  nowIso,
  parseModelJSON,
  pathExists,
  readJsonFile,
  sanitizeEscaping,
  slugify,
  writeFileAtomic,
  writeJsonAtomic,
} from "./fs-utils.mjs";
import {
  claimJobBatch,
  dbPathFor,
  enqueueJsonJobs,
  enqueueMarkdownJobs,
  fetchIncompleteJobIndices,
  fetchOrderedResults,
  getJobStats,
  getMeta,
  openWorkdirDB,
  resetFailedJobs,
  resetStaleProcessing,
  saveJsonJobResult,
  saveMarkdownJobResult,
} from "./db.mjs";
import { BUILTIN_PRESET_NAMES, resolveFormattingGuide } from "./presets.mjs";
import {
  buildGlossaryPrompt,
  buildJsonAnalysisPrompt,
  buildMarkdownSummaryPrompt,
  buildRegionalExpertsPrompt,
} from "./prompts.mjs";
import {
  validateConfig,
  validateExperts,
  validateGlossary,
  validateJsonAnalysis,
  validateMarkdownSummary,
} from "./schemas.mjs";
import {
  detectLineEnding,
  reassembleMarkdown,
  segmentMarkdown,
} from "./splitters/markdown.mjs";
import {
  compareJsonStructure,
  decomposeJson,
  reassembleJson,
} from "./splitters/json.mjs";
import {
  compareJsonPlaceholders,
  comparePlaceholders,
  isVerifiedLanguageMatch,
  looksUntranslatedProse,
} from "./validation.mjs";

export const runnerError = (reason, message) =>
  Object.assign(new Error(message), { reason });

export const artifactsDirFor = (workDir) => path.join(workDir, "artifacts");

export const analysisFilenameFor = (mode) =>
  mode === "json" ? "analysis.json" : "summary.json";

const LANGUAGE_CODE_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;

const validateParsedLanguages = (entries) => {
  const seen = new Set();
  return entries.map((entry) => {
    if (!isPlainObject(entry)) {
      throw runnerError(
        "invalid-languages",
        "Each target language entry must be an object with language_code and language_name"
      );
    }
    const code = String(entry.language_code ?? "").trim().toLowerCase();
    const name = String(entry.language_name ?? "").trim();
    if (!code || !LANGUAGE_CODE_RE.test(code)) {
      throw runnerError(
        "invalid-languages",
        `Invalid language_code '${entry.language_code}'; expected a BCP-47 tag like 'es', 'fr', 'pt-br', or 'zh-cn'`
      );
    }
    if (!name) {
      throw runnerError(
        "invalid-languages",
        `Missing language_name for language_code '${code}'`
      );
    }
    if (seen.has(code)) {
      throw runnerError(
        "invalid-languages",
        `Duplicate target language_code '${code}'`
      );
    }
    seen.add(code);
    return { language_code: code, language_name: name };
  });
};

export const parseLanguagesSpec = (spec) => {
  if (Array.isArray(spec)) return validateParsedLanguages(spec);
  if (typeof spec !== "string" || !spec.trim()) return [];
  const rawEntries = spec
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf(":");
      if (idx === -1) {
        const code = entry.toLowerCase();
        return { language_code: code, language_name: defaultLanguageName(code) };
      }
      const code = entry.slice(0, idx).trim().toLowerCase();
      const name = entry.slice(idx + 1).trim();
      if (!code || !name) {
        throw runnerError(
          "invalid-languages",
          `Invalid language spec '${entry}'; expected 'code:Language Name' (e.g. 'es:Spanish')`
        );
      }
      return { language_code: code, language_name: name };
    });
  return validateParsedLanguages(rawEntries);
};

const COMMON_LANGUAGES = {
  ar: "Arabic",
  bn: "Bengali",
  cs: "Czech",
  da: "Danish",
  de: "German",
  el: "Greek",
  en: "English",
  es: "Spanish",
  fa: "Persian",
  fi: "Finnish",
  fr: "French",
  he: "Hebrew",
  hi: "Hindi",
  hu: "Hungarian",
  id: "Indonesian",
  it: "Italian",
  ja: "Japanese",
  ko: "Korean",
  ms: "Malay",
  nl: "Dutch",
  no: "Norwegian",
  pl: "Polish",
  pt: "Portuguese",
  "pt-br": "Brazilian Portuguese",
  ro: "Romanian",
  ru: "Russian",
  sv: "Swedish",
  th: "Thai",
  tr: "Turkish",
  uk: "Ukrainian",
  ur: "Urdu",
  vi: "Vietnamese",
  zh: "Simplified Chinese",
  "zh-cn": "Simplified Chinese",
  "zh-tw": "Traditional Chinese",
};

const defaultLanguageName = (code) =>
  COMMON_LANGUAGES[code.toLowerCase()] || code.toUpperCase();

/**
 * Initialize a new translation workdir. Refuses to overwrite an existing workdir.
 * Validates all inputs (source JSON, custom guide, glossary, languages, chunk size)
 * BEFORE mutating the filesystem so failed inits leave no partial directories.
 */
export const initRun = async ({
  sourceFile,
  toLanguages,
  fromLanguage = "English",
  mode = "auto",
  voice = null,
  formatPreset = "standard",
  formatGuidePath = null,
  glossaryPath = null,
  skipGlossary = false,
  maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES,
  workDir = null,
  outDir = null,
  cwd = process.cwd(),
}) => {
  if (!sourceFile) {
    throw runnerError("source-missing", "Source file path is required");
  }
  const resolvedSource = path.resolve(cwd, sourceFile);
  if (!(await fileExists(resolvedSource))) {
    throw runnerError("source-missing", `Source file does not exist: ${resolvedSource}`);
  }

  const parsedLanguages = parseLanguagesSpec(toLanguages);
  if (parsedLanguages.length === 0) {
    throw runnerError(
      "invalid-languages",
      "At least one target language is required (e.g. --to es:Spanish,fr:French)"
    );
  }

  const resolvedMode =
    mode === "auto" || !mode ? detectModeFromFilename(resolvedSource) : mode;
  if (!MODES.includes(resolvedMode)) {
    throw runnerError(
      "invalid-mode",
      `Unknown mode '${resolvedMode}'; expected one of: ${MODES.join(", ")}`
    );
  }

  if (!formatGuidePath && !BUILTIN_PRESET_NAMES.includes(formatPreset)) {
    throw runnerError(
      "invalid-preset",
      `Unknown format preset '${formatPreset}'; expected one of: ${BUILTIN_PRESET_NAMES.join(", ")}`
    );
  }

  const parsedMaxChunkBytes = Number(maxChunkBytes);
  if (!Number.isInteger(parsedMaxChunkBytes) || parsedMaxChunkBytes < 0) {
    throw runnerError(
      "invalid-config",
      `maxChunkBytes must be a non-negative integer (got '${maxChunkBytes}')`
    );
  }

  // Validate source JSON upfront if mode === "json"
  if (resolvedMode === "json") {
    try {
      JSON.parse(await readFile(resolvedSource, "utf8"));
    } catch (err) {
      throw runnerError("invalid-source-json", `Source JSON is invalid: ${err.message}`);
    }
  }

  // Validate optional custom formatting guide BEFORE creating workdir
  let resolvedGuide = null;
  if (formatGuidePath) {
    resolvedGuide = path.resolve(cwd, formatGuidePath);
    if (!(await fileExists(resolvedGuide))) {
      throw runnerError(
        "format-guide-missing",
        `Custom format guide does not exist: ${resolvedGuide}`
      );
    }
  }

  // Validate optional pre-existing glossary BEFORE creating workdir
  let importedGlossary = null;
  if (glossaryPath) {
    const resolvedGlossary = path.resolve(cwd, glossaryPath);
    if (!(await fileExists(resolvedGlossary))) {
      throw runnerError(
        "glossary-missing",
        `Glossary file does not exist: ${resolvedGlossary}`
      );
    }
    let rawGlossary;
    try {
      rawGlossary = await readJsonFile(resolvedGlossary);
    } catch (err) {
      throw runnerError(
        "invalid-glossary",
        `Supplied glossary is not valid JSON: ${err.message}`
      );
    }
    const expectedCodes = parsedLanguages.map((l) => l.language_code);
    const check = validateGlossary(rawGlossary, expectedCodes);
    if (!check.ok) {
      throw runnerError(
        "invalid-glossary",
        `Supplied glossary failed validation: ${check.errors.join("; ")}`
      );
    }
    importedGlossary = rawGlossary;
  }

  const sourceFilename = path.basename(resolvedSource);
  const slug = slugify(sourceFilename);
  const resolvedWorkDir = path.resolve(
    cwd,
    workDir || path.join(".pi-translate", slug)
  );

  const present = [];
  for (const fname of ["config.json", "status.json", "translation.db"]) {
    if (await pathExists(path.join(resolvedWorkDir, fname))) present.push(fname);
  }
  if (present.length > 0) {
    throw runnerError(
      "workdir-exists",
      `Refusing to initialize ${resolvedWorkDir}: already contains ${present.join(" and ")}. Resume it instead.`
    );
  }

  const resolvedOutDir = outDir ? path.resolve(cwd, outDir) : null;
  const savedFormatGuide = resolvedGuide ? "format-guide.md" : null;

  const config = {
    schemaVersion: 1,
    mode: resolvedMode,
    slug,
    source_path: resolvedSource,
    source_filename: sourceFilename,
    from_language: fromLanguage,
    to_languages: parsedLanguages,
    author_voice: voice || null,
    format_preset: formatPreset,
    format_guide_artifact: savedFormatGuide,
    max_chunk_bytes: parsedMaxChunkBytes,
    out_dir: resolvedOutDir,
  };

  const cfgCheck = validateConfig(config);
  if (!cfgCheck.ok) {
    throw runnerError("invalid-config", cfgCheck.errors.join("; "));
  }

  const artifactsDir = artifactsDirFor(resolvedWorkDir);
  await mkdir(artifactsDir, { recursive: true });
  await mkdir(path.join(resolvedWorkDir, "logs"), { recursive: true });

  // Copy source file into artifacts/
  await copyFile(resolvedSource, path.join(artifactsDir, sourceFilename));

  // Snapshot custom formatting guide if provided
  if (resolvedGuide && savedFormatGuide) {
    await copyFile(resolvedGuide, path.join(artifactsDir, savedFormatGuide));
  }

  // Persist imported glossary if provided
  const glossaryImported = importedGlossary !== null;
  if (glossaryImported) {
    await writeJsonAtomic(path.join(artifactsDir, "glossary.json"), importedGlossary);
  }

  const startedAt = nowIso();
  const tasks = {};
  for (const step of STEPS_BY_MODE[resolvedMode]) {
    let initialState = "pending";
    if (step === "glossary") {
      if (glossaryImported) initialState = "done";
      else if (skipGlossary) initialState = "skipped";
    }
    tasks[step] = {
      state: initialState,
      attempts: 0,
      consecutiveFailures: 0,
      lastGateExit: initialState === "done" ? 0 : null,
      updatedAt: startedAt,
    };
  }

  const status = {
    mode: resolvedMode,
    slug,
    startedAt,
    tasks,
  };

  await writeJsonAtomic(path.join(resolvedWorkDir, "config.json"), config);
  await writeJsonAtomic(path.join(resolvedWorkDir, "status.json"), status);

  return {
    workDir: resolvedWorkDir,
    config,
    status,
  };
};

export const loadRun = async (workDir) => {
  const resolved = path.resolve(workDir);
  if (!(await dirExists(resolved))) {
    throw runnerError("workdir-missing", `Workdir does not exist: ${resolved}`);
  }
  let config;
  try {
    config = await readJsonFile(path.join(resolved, "config.json"));
  } catch (err) {
    throw runnerError("missing-config", `Unable to read config.json in ${resolved}: ${err.message}`);
  }
  let status;
  try {
    status = await readJsonFile(path.join(resolved, "status.json"));
  } catch (err) {
    throw runnerError("missing-status", `Unable to read status.json in ${resolved}: ${err.message}`);
  }
  const cfgCheck = validateConfig(config);
  if (!cfgCheck.ok) {
    throw runnerError("corrupt-config", cfgCheck.errors.join("; "));
  }
  if (!isPlainObject(status) || !isPlainObject(status.tasks) || !MODES.includes(status.mode)) {
    throw runnerError("corrupt-status", `status.json in ${resolved} is corrupt`);
  }
  return { workDir: resolved, config, status };
};

export const getStatus = async (workDir) => {
  const { workDir: resolved, config, status } = await loadRun(workDir);
  let dbStats = null;
  if (await fileExists(dbPathFor(resolved))) {
    const db = await openWorkdirDB(resolved, { readonly: true });
    try {
      dbStats = getJobStats(
        db,
        config.mode,
        config.to_languages.map((l) => l.language_code)
      );
    } finally {
      db.close();
    }
  }
  return { workDir: resolved, config, status, db: dbStats };
};

export const getNextStep = async (workDir) => {
  const { workDir: resolved, config, status } = await loadRun(workDir);
  const steps = STEPS_BY_MODE[config.mode];

  const failed = steps.filter((s) => status.tasks[s]?.state === "failed");
  if (failed.length > 0) {
    return {
      ok: false,
      reason: "task-failed",
      mode: config.mode,
      workDir: resolved,
      failedTasks: failed,
    };
  }

  const nextTask = steps.find((s) => {
    const st = status.tasks[s]?.state;
    return st !== "done" && st !== "skipped";
  });

  if (!nextTask) {
    return {
      ok: true,
      complete: true,
      mode: config.mode,
      workDir: resolved,
      outputs: config.to_languages.map((l) =>
        path.join(
          artifactsDirFor(resolved),
          buildOutputFilename(config.source_filename, l.language_code)
        )
      ),
    };
  }

  const kind = DETERMINISTIC_STEPS.has(nextTask) ? "deterministic" : "llm";
  const requiredInputs = requiredInputsFor(config, nextTask);

  return {
    ok: true,
    complete: false,
    mode: config.mode,
    workDir: resolved,
    step: nextTask,
    kind,
    requiredInputs,
  };
};

export const requiredInputsFor = (config, step) => {
  const analysisFile = analysisFilenameFor(config.mode);
  switch (step) {
    case "analyze":
      return [`artifacts/${config.source_filename}`];
    case "experts":
      return [`artifacts/${analysisFile}`];
    case "glossary":
      return [`artifacts/${config.source_filename}`, `artifacts/${analysisFile}`, "artifacts/experts.json"];
    case "prepare":
      return [`artifacts/${config.source_filename}`, `artifacts/${analysisFile}`, "artifacts/experts.json"];
    case "translate":
      return ["translation.db", `artifacts/${analysisFile}`, "artifacts/experts.json"];
    case "assemble":
      return ["translation.db"];
    default:
      return [];
  }
};

/**
 * Safely reset stale processing jobs, failed jobs, and/or unlock a step in status.json
 * without ever hand-editing status.json or SQLite.
 */
export const resetRun = async (
  workDir,
  { stale = false, failed = false, step = null } = {}
) => {
  if (!stale && !failed && !step) {
    throw runnerError(
      "usage-error",
      "reset requires at least one of --stale, --failed, or --step <step>"
    );
  }
  const { workDir: resolved, config, status } = await loadRun(workDir);
  const validSteps = STEPS_BY_MODE[config.mode];

  if (step !== null && step !== undefined) {
    if (!validSteps.includes(step)) {
      throw runnerError(
        "unknown-step",
        `Unknown step '${step}' for mode '${config.mode}'; expected one of: ${validSteps.join(", ")}`
      );
    }
    if (!status.tasks[step]) {
      throw runnerError("step-not-in-status", `Step '${step}' missing from status.json`);
    }
  }

  let resetStaleCount = 0;
  let resetFailedCount = 0;
  if ((stale || failed) && (await fileExists(dbPathFor(resolved)))) {
    const db = await openWorkdirDB(resolved);
    try {
      if (stale) resetStaleCount = resetStaleProcessing(db, config.mode);
      if (failed) resetFailedCount = resetFailedJobs(db, config.mode);
    } finally {
      db.close();
    }
  }

  let resetStepName = null;
  if (step) {
    const entry = status.tasks[step];
    entry.state = "pending";
    entry.consecutiveFailures = 0;
    entry.lastGateExit = null;
    entry.updatedAt = nowIso();
    await writeJsonAtomic(path.join(resolved, "status.json"), status);
    resetStepName = step;
  }

  return {
    ok: true,
    workDir: resolved,
    mode: config.mode,
    resetStaleCount,
    resetFailedCount,
    resetStep: resetStepName,
  };
};

/**
 * Deterministic prepare step: create SQLite tables, decompose source into segments/chunks,
 * and complete passthrough jobs immediately across all target languages.
 */
export const prepareRun = async (workDir) => {
  const { workDir: resolved, config } = await loadRun(workDir);
  const sourcePath = path.join(artifactsDirFor(resolved), config.source_filename);
  const raw = await readFile(sourcePath, "utf8");
  const languageCodes = config.to_languages.map((l) => l.language_code);

  const db = await openWorkdirDB(resolved);
  try {
    if (config.mode === "markdown") {
      const eol = detectLineEnding(raw);
      const segments = segmentMarkdown(raw);
      const summary = enqueueMarkdownJobs(db, segments, languageCodes, { eol });
      const stats = getJobStats(db, "markdown", languageCodes);
      return {
        mode: "markdown",
        eol,
        totalJobs: stats.total,
        passthroughJobs: stats.passthrough,
        translatableJobs: stats.total - stats.passthrough,
        inserted: summary.inserted,
        alreadyPrepared: summary.existing > 0,
      };
    }

    const parsedJson = JSON.parse(raw);
    const decomposed = decomposeJson(parsedJson, {
      maxChunkBytes: config.max_chunk_bytes,
    });
    const summary = enqueueJsonJobs(db, decomposed, languageCodes);
    const stats = getJobStats(db, "json", languageCodes);
    return {
      mode: "json",
      rootType: decomposed.rootType,
      totalJobs: stats.total,
      passthroughJobs: stats.passthrough,
      translatableJobs: stats.total - stats.passthrough,
      inserted: summary.inserted,
      alreadyPrepared: summary.existing > 0,
    };
  } finally {
    db.close();
  }
};

/**
 * Build ready-to-send prompt(s) for macro LLM steps (analyze, experts, glossary).
 */
export const buildStepPrompts = async (workDir, step) => {
  const { workDir: resolved, config } = await loadRun(workDir);
  const artifactsDir = artifactsDirFor(resolved);

  if (step === "analyze") {
    const content = await readFile(path.join(artifactsDir, config.source_filename), "utf8");
    const prompt =
      config.mode === "json"
        ? buildJsonAnalysisPrompt({ content, sourceFilename: config.source_filename })
        : buildMarkdownSummaryPrompt({ content, sourceFilename: config.source_filename });
    return {
      step,
      mode: config.mode,
      targetArtifact: analysisFilenameFor(config.mode),
      prompts: [{ id: "analyze", ...prompt }],
    };
  }

  if (step === "experts") {
    const analysis = await readJsonFile(path.join(artifactsDir, analysisFilenameFor(config.mode)));
    const prompts = config.to_languages.map(({ language_code, language_name }) => ({
      id: language_code,
      language_code,
      language_name,
      ...buildRegionalExpertsPrompt({
        mode: config.mode,
        analysis,
        languageName: language_name,
      }),
    }));
    return {
      step,
      mode: config.mode,
      targetArtifact: "experts.json",
      note: 'Combine each language response into one JSON object keyed by language_code: { "es": { "language": "Spanish", "experts": [...] }, ... }',
      prompts,
    };
  }

  if (step === "glossary") {
    const content = await readFile(path.join(artifactsDir, config.source_filename), "utf8");
    const analysis = await readJsonFile(path.join(artifactsDir, analysisFilenameFor(config.mode)));
    const expertsByLanguage = await readJsonFile(path.join(artifactsDir, "experts.json"));
    const prompt = buildGlossaryPrompt({
      mode: config.mode,
      content,
      analysis,
      expertsByLanguage,
      toLanguages: config.to_languages,
      sourceLanguage: config.from_language,
    });
    return {
      step,
      mode: config.mode,
      targetArtifact: "glossary.json",
      prompts: [{ id: "glossary", ...prompt }],
    };
  }

  throw runnerError(
    "invalid-prompt-step",
    `Step '${step}' does not use macro prompts (supported: analyze, experts, glossary). Use 'batch claim' for translate.`
  );
};

/**
 * Validate and persist an LLM-generated artifact for analyze, experts, or glossary.
 */
export const submitArtifact = async (workDir, step, rawInput) => {
  const { workDir: resolved, config } = await loadRun(workDir);
  const artifactsDir = artifactsDirFor(resolved);
  const expectedCodes = config.to_languages.map((l) => l.language_code);

  let parsed;
  try {
    parsed = typeof rawInput === "string" ? parseModelJSON(rawInput) : rawInput;
  } catch (err) {
    throw runnerError("invalid-json", `Submitted ${step} payload is not valid JSON: ${err.message}`);
  }

  let filename;
  let validation;
  if (step === "analyze") {
    filename = analysisFilenameFor(config.mode);
    validation =
      config.mode === "json"
        ? validateJsonAnalysis(parsed)
        : validateMarkdownSummary(parsed);
  } else if (step === "experts") {
    filename = "experts.json";
    validation = validateExperts(parsed, expectedCodes);
  } else if (step === "glossary") {
    filename = "glossary.json";
    validation = validateGlossary(parsed, expectedCodes);
  } else {
    throw runnerError(
      "invalid-submit-step",
      `Cannot submit artifact for step '${step}' (supported: analyze, experts, glossary)`
    );
  }

  if (!validation.ok) {
    throw runnerError(
      "schema-validation-failed",
      `Validation failed for ${filename}: ${validation.errors.join("; ")}`
    );
  }

  const targetPath = path.join(artifactsDir, filename);
  await writeJsonAtomic(targetPath, parsed);
  return { artifact: filename, path: targetPath };
};

export const loadMacroContext = async (workDir, config) => {
  const artifactsDir = artifactsDirFor(workDir);
  const analysis = await readJsonFile(path.join(artifactsDir, analysisFilenameFor(config.mode)));
  const expertsByLanguage = await readJsonFile(path.join(artifactsDir, "experts.json"));
  let glossary = null;
  const glossaryPath = path.join(artifactsDir, "glossary.json");
  if (await fileExists(glossaryPath)) {
    glossary = await readJsonFile(glossaryPath);
  }
  const formattingGuide =
    config.mode === "markdown"
      ? await resolveFormattingGuide({
          preset: config.format_preset || "standard",
          customGuidePath: config.format_guide_artifact
            ? path.join(artifactsDir, config.format_guide_artifact)
            : null,
        })
      : null;

  return { analysis, expertsByLanguage, glossary, formattingGuide };
};

/**
 * Claim a batch of pending jobs for Pi subagent workers to translate in parallel.
 */
export const claimBatch = async (
  workDir,
  { size = 5, resetStale = false, maxRetries = DEFAULT_MAX_RETRIES } = {}
) => {
  const { workDir: resolved, config } = await loadRun(workDir);
  const expectedCodes = config.to_languages.map((l) => l.language_code);
  const context = await loadMacroContext(resolved, config);

  const db = await openWorkdirDB(resolved);
  try {
    let resetCount = 0;
    if (resetStale) {
      resetCount = resetStaleProcessing(db, config.mode);
    }
    const jobs = claimJobBatch(db, config.mode, {
      size,
      maxRetries,
      expectedLanguageCodes: expectedCodes,
    });
    const stats = getJobStats(db, config.mode, expectedCodes);

    return {
      mode: config.mode,
      workDir: resolved,
      from_language: config.from_language,
      to_languages: config.to_languages,
      author_voice: config.author_voice,
      resetStaleCount: resetCount,
      remainingStats: stats,
      context: {
        analysis: context.analysis,
        experts: context.expertsByLanguage,
        glossary: context.glossary,
        formatting_guide: context.formattingGuide,
      },
      jobs: jobs.map((job) =>
        config.mode === "markdown"
          ? {
              job_id: job.id,
              segment_index: job.segment_index,
              segment_type: job.segment_type,
              segment_content: job.segment_content,
              preceding_context: job.preceding_context,
              following_context: job.following_context,
              missing_languages: job.missing_languages,
            }
          : {
              job_id: job.id,
              job_index: job.job_index,
              key_name: job.key_name,
              value_type: job.value_type,
              value_content: job.value_content,
              missing_languages: job.missing_languages,
            }
      ),
    };
  } finally {
    db.close();
  }
};

/**
 * Validate and persist a batch of translations produced by a Pi subagent worker.
 *
 * Expected payload shape:
 * - Markdown: { results: [{ job_id, language_code, translated, verified_language?, extracted_terms?, localized_terms? }] }
 * - JSON:     { results: [{ job_id, language_code, translated, verified_language? }] }
 *   where `translated` is either the translated JS value or a JSON-encoded string matching the job's value_type.
 */
export const saveBatchResults = async (
  workDir,
  rawPayload,
  { requireVerifiedLanguage = false } = {}
) => {
  const { workDir: resolved, config } = await loadRun(workDir);
  const expectedCodes = config.to_languages.map((l) => l.language_code);
  const langByCode = new Map(config.to_languages.map((l) => [l.language_code, l]));

  let payload;
  try {
    payload =
      typeof rawPayload === "string"
        ? parseModelJSON(rawPayload, { sanitize: config.mode === "json" })
        : rawPayload;
  } catch (err) {
    throw runnerError("invalid-json", `Batch results payload is not valid JSON: ${err.message}`);
  }

  const items = Array.isArray(payload) ? payload : payload?.results;
  if (!Array.isArray(items) || items.length === 0) {
    throw runnerError(
      "empty-batch",
      "Batch results payload must be a non-empty array or { results: [...] }"
    );
  }

  const db = await openWorkdirDB(resolved);
  const saved = [];
  const rejected = [];

  try {
    for (const item of items) {
      if (!isPlainObject(item) || !item.job_id || !item.language_code) {
        rejected.push({ item, error: "Each result requires job_id and language_code" });
        continue;
      }
      const langObj = langByCode.get(item.language_code);
      if (!langObj) {
        rejected.push({
          job_id: item.job_id,
          language_code: item.language_code,
          error: `Unknown language_code '${item.language_code}'`,
        });
        continue;
      }

      // Enforce verified_language whenever supplied (or required)
      const hasVerifiedField =
        Object.prototype.hasOwnProperty.call(item, "verified_language") &&
        item.verified_language !== undefined &&
        item.verified_language !== null;
      if (hasVerifiedField || (requireVerifiedLanguage && config.mode === "markdown")) {
        if (
          !isVerifiedLanguageMatch(item.verified_language, {
            language_code: langObj.language_code,
            language_name: langObj.language_name,
            from_language: config.from_language,
          })
        ) {
          rejected.push({
            job_id: item.job_id,
            language_code: item.language_code,
            error: `verified_language mismatch: expected '${langObj.language_name}', got ${JSON.stringify(item.verified_language)}`,
          });
          continue;
        }
      }

      if (config.mode === "markdown") {
        const job = db
          .prepare(`SELECT * FROM translation_jobs WHERE id = ?`)
          .get(item.job_id);
        if (!job) {
          rejected.push({ job_id: item.job_id, error: "Unknown job_id" });
          continue;
        }
        const translatedText = item.translated ?? item.translated_content;
        if (typeof translatedText !== "string" || translatedText.trim().length === 0) {
          rejected.push({
            job_id: item.job_id,
            language_code: item.language_code,
            error: "translated text must be a non-empty string",
          });
          continue;
        }

        // Guard against accidentally returning untranslated source prose
        if (
          !job.passthrough &&
          looksUntranslatedProse(job.segment_content, translatedText, {
            fromLanguage: config.from_language,
            targetLanguageName: langObj.language_name,
          })
        ) {
          rejected.push({
            job_id: item.job_id,
            language_code: item.language_code,
            error: `Translated segment appears untranslated (identical to ${config.from_language} source)`,
          });
          continue;
        }

        // Guard interpolation placeholder preservation on translatable segments
        if (!job.passthrough) {
          const ph = comparePlaceholders(job.segment_content, translatedText);
          if (!ph.ok) {
            rejected.push({
              job_id: item.job_id,
              language_code: item.language_code,
              error: `Placeholder mismatch: missing=${JSON.stringify(ph.missing)} extra=${JSON.stringify(ph.extra)}`,
            });
            continue;
          }
        }

        const res = saveMarkdownJobResult(db, {
          jobId: item.job_id,
          languageCode: item.language_code,
          translatedContent: translatedText,
          extractedTerms: item.extracted_terms ?? null,
          localizedTerms: item.localized_terms ?? null,
          expectedLanguageCodes: expectedCodes,
        });
        saved.push({
          job_id: item.job_id,
          language_code: item.language_code,
          jobComplete: res.jobComplete,
        });
      } else {
        const job = db
          .prepare(`SELECT * FROM json_translation_jobs WHERE id = ?`)
          .get(item.job_id);
        if (!job) {
          rejected.push({ job_id: item.job_id, error: "Unknown job_id" });
          continue;
        }
        const rawVal = Object.prototype.hasOwnProperty.call(item, "translated")
          ? item.translated
          : item.translated_value;
        if (rawVal === undefined) {
          rejected.push({
            job_id: item.job_id,
            language_code: item.language_code,
            error: "Missing 'translated' value",
          });
          continue;
        }

        const sourceAllowsOverEscape = hasOverEscaping(job.value_content);
        let translatedObj;
        let serialized;
        try {
          if (typeof rawVal === "string" && job.value_type !== "string") {
            const candidate = sourceAllowsOverEscape ? rawVal : sanitizeEscaping(rawVal);
            translatedObj = JSON.parse(candidate);
          } else {
            translatedObj = rawVal;
          }
          const rawSerialized = JSON.stringify(translatedObj);
          serialized = sourceAllowsOverEscape
            ? rawSerialized
            : sanitizeEscaping(rawSerialized);
          // Re-parse to confirm clean valid JSON after sanitization
          translatedObj = JSON.parse(serialized);
        } catch (err) {
          rejected.push({
            job_id: item.job_id,
            language_code: item.language_code,
            error: `Invalid translated JSON value: ${err.message}`,
          });
          continue;
        }

        // Verify structural preservation against original chunk value immediately
        const originalObj = JSON.parse(job.value_content);
        const structFindings = compareJsonStructure(originalObj, translatedObj, job.key_name);
        if (structFindings.length > 0) {
          rejected.push({
            job_id: item.job_id,
            language_code: item.language_code,
            error: `JSON structure mismatch: ${JSON.stringify(structFindings)}`,
          });
          continue;
        }

        // Verify interpolation placeholders across all string leaves immediately
        const phFindings = compareJsonPlaceholders(originalObj, translatedObj, job.key_name);
        if (phFindings.length > 0) {
          rejected.push({
            job_id: item.job_id,
            language_code: item.language_code,
            error: `Placeholder mismatch: ${JSON.stringify(phFindings)}`,
          });
          continue;
        }

        const res = saveJsonJobResult(db, {
          jobId: item.job_id,
          languageCode: item.language_code,
          translatedValue: serialized,
          expectedLanguageCodes: expectedCodes,
        });
        saved.push({
          job_id: item.job_id,
          language_code: item.language_code,
          jobComplete: res.jobComplete,
        });
      }
    }

    const stats = getJobStats(db, config.mode, expectedCodes);
    return {
      ok: rejected.length === 0,
      savedCount: saved.length,
      rejectedCount: rejected.length,
      saved,
      rejected,
      stats,
    };
  } finally {
    db.close();
  }
};

/**
 * Deterministic assemble step: reconstruct per-language outputs from SQLite in exact order.
 * Does not copy incomplete outputs to `out_dir` when gaps exist.
 */
export const assembleRun = async (workDir) => {
  const { workDir: resolved, config } = await loadRun(workDir);
  const artifactsDir = artifactsDirFor(resolved);
  const db = await openWorkdirDB(resolved, { readonly: true });

  try {
    const gaps = fetchIncompleteJobIndices(db, config.mode);
    const hasGaps = gaps.length > 0;
    const files = [];
    const copiedTo = [];
    const rootType = config.mode === "json" ? getMeta(db, "json_root_type") || "object" : null;
    const markdownEol = config.mode === "markdown" ? getMeta(db, "markdown_eol") || "\n" : "\n";

    for (const { language_code } of config.to_languages) {
      const outputFilename = buildOutputFilename(config.source_filename, language_code);
      const outputPath = path.join(artifactsDir, outputFilename);
      const rows = fetchOrderedResults(db, config.mode, language_code);

      let outputText;
      if (config.mode === "markdown") {
        outputText = reassembleMarkdown(rows, { eol: markdownEol });
      } else {
        const assembled =
          rows.length === 0
            ? rootType === "array"
              ? []
              : {}
            : reassembleJson(rows, rootType);
        outputText = `${JSON.stringify(assembled, null, 2)}\n`;
      }

      await writeFileAtomic(outputPath, outputText);
      files.push({
        language_code,
        filename: outputFilename,
        path: outputPath,
        unitCount: rows.length,
      });

      if (config.out_dir && !hasGaps) {
        await mkdir(config.out_dir, { recursive: true });
        const dest = path.join(config.out_dir, outputFilename);
        await writeFileAtomic(dest, outputText);
        copiedTo.push(dest);
      }
    }

    return {
      mode: config.mode,
      files,
      copiedTo,
      gaps,
      hasGaps,
    };
  } finally {
    db.close();
  }
};
