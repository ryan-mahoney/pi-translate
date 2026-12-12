import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CONCURRENCY, DEFAULT_MAX_RETRIES, STEPS_BY_MODE } from "./constants.mjs";
import {
  getCompletedLanguagesForJob,
  listRunnableJobs,
  markJobComplete,
  markJobFailed,
  markJobProcessing,
  openWorkdirDB,
  resetStaleProcessing,
  runBatch,
  saveJsonJobResult,
  saveMarkdownJobResult,
} from "./db.mjs";
import { hasOverEscaping, nowIso, parseModelJSON, sanitizeEscaping } from "./fs-utils.mjs";
import { gateStep } from "./gates.mjs";
import {
  buildContentTranslationPrompt,
  buildJsonTranslationPrompt,
  buildTermExtractionPrompt,
  buildTermLocalizationPrompt,
} from "./prompts.mjs";
import {
  assembleRun,
  buildStepPrompts,
  loadMacroContext,
  loadRun,
  prepareRun,
  runnerError,
  submitArtifact,
} from "./runner.mjs";
import { compareJsonStructure } from "./splitters/json.mjs";
import {
  compareJsonPlaceholders,
  comparePlaceholders,
  isVerifiedLanguageMatch,
  looksUntranslatedProse,
} from "./validation.mjs";

const createStageLogger = async (workDir) => {
  const logsDir = path.join(workDir, "logs");
  await mkdir(logsDir, { recursive: true });
  return async (filename, record) => {
    const line = `${JSON.stringify({ ts: nowIso(), ...record })}\n`;
    await appendFile(path.join(logsDir, filename), line, "utf8").catch(() => {});
  };
};

export const resolveApiConfig = (overrides = {}) => {
  const env = process.env;

  let apiBase = overrides.apiBase || env.PI_TRANSLATE_API_BASE || null;
  let apiKey = overrides.apiKey || env.PI_TRANSLATE_API_KEY || null;
  let model = overrides.model || env.PI_TRANSLATE_MODEL || null;
  let fastModel = overrides.fastModel || env.PI_TRANSLATE_FAST_MODEL || null;

  if (!apiKey) {
    if (env.OPENROUTER_API_KEY) {
      apiKey = env.OPENROUTER_API_KEY;
      apiBase ||= "https://openrouter.ai/api/v1";
      model ||= "qwen/qwen3-235b-a22b";
      fastModel ||= "qwen/qwen3-30b-a3b";
    } else if (env.DEEPSEEK_API_KEY) {
      apiKey = env.DEEPSEEK_API_KEY;
      apiBase ||= "https://api.deepseek.com/v1";
      model ||= "deepseek-chat";
      fastModel ||= "deepseek-chat";
    } else if (env.DASHSCOPE_API_KEY) {
      apiKey = env.DASHSCOPE_API_KEY;
      apiBase ||= "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";
      model ||= "qwen-plus";
      fastModel ||= "qwen-flash";
    } else if (env.OPENAI_API_KEY) {
      apiKey = env.OPENAI_API_KEY;
      apiBase ||= "https://api.openai.com/v1";
      model ||= "gpt-4.1";
      fastModel ||= "gpt-4.1-mini";
    }
  }

  if (!apiBase) apiBase = "https://api.openai.com/v1";
  if (!model) {
    throw runnerError(
      "missing-api-model",
      "No model configured. Pass --model <name> or set PI_TRANSLATE_MODEL (or OPENAI_API_KEY / OPENROUTER_API_KEY / DEEPSEEK_API_KEY / DASHSCOPE_API_KEY)."
    );
  }
  if (!apiKey && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(apiBase)) {
    throw runnerError(
      "missing-api-key",
      "No API key configured. Pass --api-key or set PI_TRANSLATE_API_KEY / OPENAI_API_KEY / OPENROUTER_API_KEY / DEEPSEEK_API_KEY / DASHSCOPE_API_KEY."
    );
  }

  return {
    apiBase: apiBase.replace(/\/+$/, ""),
    apiKey: apiKey || "",
    model,
    fastModel: fastModel || model,
    temperature: overrides.temperature ?? 0.2,
    timeoutMs: overrides.timeoutMs ?? 120_000,
  };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const retryDelayMs = (attempt, response = null) => {
  if (response) {
    const ra = response.headers?.get?.("retry-after");
    if (ra) {
      const secs = Number(ra);
      if (Number.isFinite(secs) && secs >= 0) {
        return Math.min(30_000, Math.round(secs * 1000));
      }
    }
  }
  return 500 * 2 ** attempt;
};

export const callChatCompletion = async ({
  apiConfig,
  model,
  system,
  user,
  maxHttpRetries = 3,
}) => {
  const url = `${apiConfig.apiBase}/chat/completions`;
  const headers = {
    "content-type": "application/json",
  };
  if (apiConfig.apiKey) {
    headers.authorization = `Bearer ${apiConfig.apiKey}`;
  }

  let lastErr;
  for (let attempt = 0; attempt <= maxHttpRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), apiConfig.timeoutMs);
    try {
      const response = await fetch(url, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model,
          temperature: apiConfig.temperature,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        const retryable = response.status === 429 || response.status >= 500;
        const err = Object.assign(
          new Error(`HTTP ${response.status}: ${bodyText.slice(0, 300)}`),
          { status: response.status, nonRetryable: !retryable }
        );
        if (retryable && attempt < maxHttpRetries) {
          lastErr = err;
          await sleep(retryDelayMs(attempt, response));
          continue;
        }
        throw err;
      }

      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== "string" || content.trim().length === 0) {
        throw new Error("Empty content in chat completion response");
      }
      return content;
    } catch (err) {
      lastErr = err;
      if (err.nonRetryable || err.name === "SyntaxError") {
        throw err;
      }
      if (attempt < maxHttpRetries) {
        await sleep(retryDelayMs(attempt));
        continue;
      }
      throw lastErr;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
};

/**
 * Execute all pending/failed translation jobs in SQLite using the OpenAI-compatible API runner.
 * Writes structured JSONL stage logs to `<workDir>/logs/` without polluting stdout.
 */
export const runApiTranslateJobs = async (
  workDir,
  {
    apiConfig: apiOverrides = {},
    concurrency = null,
    maxRetries = DEFAULT_MAX_RETRIES,
    onProgress = null,
  } = {}
) => {
  const { workDir: resolved, config } = await loadRun(workDir);
  const apiConfig = resolveApiConfig(apiOverrides);
  const context = await loadMacroContext(resolved, config);
  const expectedCodes = config.to_languages.map((l) => l.language_code);
  const effectiveConcurrency = concurrency ?? DEFAULT_CONCURRENCY[config.mode] ?? 10;
  const writeLog = await createStageLogger(resolved);

  const db = await openWorkdirDB(resolved);
  try {
    resetStaleProcessing(db, config.mode);
    const jobs = listRunnableJobs(db, config.mode, { maxRetries });
    if (jobs.length === 0) {
      return { completed: 0, failed: 0, total: 0 };
    }

    const processor = async (job, { attempt = 0 } = {}) => {
      markJobProcessing(db, config.mode, job.id);
      const doneSet = new Set(getCompletedLanguagesForJob(db, config.mode, job.id));
      const missingLangs = config.to_languages.filter((l) => !doneSet.has(l.language_code));

      // Resume edge case: all target languages already persisted for this job
      if (missingLangs.length === 0) {
        markJobComplete(db, config.mode, job.id);
        return;
      }

      try {
        if (config.mode === "markdown") {
          // Stage A: Term extraction (fast model, non-fatal on failure)
          let extractedTerms = [];
          const t0Term = Date.now();
          try {
            const termPrompt = buildTermExtractionPrompt({
              segmentContent: job.segment_content,
              precedingContext: job.preceding_context,
              followingContext: job.following_context,
              summary: context.analysis,
            });
            const termRaw = await callChatCompletion({
              apiConfig,
              model: apiConfig.fastModel,
              ...termPrompt,
            });
            const termParsed = parseModelJSON(termRaw);
            extractedTerms = Array.isArray(termParsed?.terms) ? termParsed.terms : [];
            await writeLog("term-extraction.jsonl", {
              job_id: job.id,
              segment_index: job.segment_index,
              model: apiConfig.fastModel,
              attempt,
              status: "ok",
              duration_ms: Date.now() - t0Term,
              term_count: extractedTerms.length,
            });
          } catch (err) {
            extractedTerms = [];
            await writeLog("term-extraction.jsonl", {
              job_id: job.id,
              segment_index: job.segment_index,
              model: apiConfig.fastModel,
              attempt,
              status: "error",
              duration_ms: Date.now() - t0Term,
              term_count: 0,
              error: err.message,
            });
          }

          for (const { language_code, language_name } of missingLangs) {
            const experts = context.expertsByLanguage?.[language_code]?.experts || [];

            // Stage B: Regional term localization (fast model, non-fatal on failure)
            let localizedTerms = [];
            if (extractedTerms.length > 0) {
              const t0Loc = Date.now();
              try {
                const locPrompt = buildTermLocalizationPrompt({
                  terms: extractedTerms,
                  languageName: language_name,
                  languageCode: language_code,
                  experts,
                  glossary: context.glossary,
                });
                const locRaw = await callChatCompletion({
                  apiConfig,
                  model: apiConfig.fastModel,
                  ...locPrompt,
                });
                const locParsed = parseModelJSON(locRaw);
                localizedTerms = Array.isArray(locParsed?.localized_terms)
                  ? locParsed.localized_terms
                  : [];
                await writeLog("term-localization.jsonl", {
                  job_id: job.id,
                  segment_index: job.segment_index,
                  language_code,
                  model: apiConfig.fastModel,
                  attempt,
                  status: "ok",
                  duration_ms: Date.now() - t0Loc,
                  input_terms: extractedTerms.length,
                  localized_count: localizedTerms.length,
                });
              } catch (err) {
                localizedTerms = [];
                await writeLog("term-localization.jsonl", {
                  job_id: job.id,
                  segment_index: job.segment_index,
                  language_code,
                  model: apiConfig.fastModel,
                  attempt,
                  status: "error",
                  duration_ms: Date.now() - t0Loc,
                  input_terms: extractedTerms.length,
                  localized_count: 0,
                  error: err.message,
                });
              }
            }

            // Stage C: Context-enriched translation with self-verification (main model)
            const t0Trans = Date.now();
            try {
              const transPrompt = buildContentTranslationPrompt({
                segmentContent: job.segment_content,
                precedingContext: job.preceding_context,
                followingContext: job.following_context,
                summary: context.analysis,
                experts,
                languageName: language_name,
                languageCode: language_code,
                sourceLanguage: config.from_language,
                authorVoice: config.author_voice,
                formattingGuide: context.formattingGuide || "",
                localizedTerms,
                glossary: context.glossary,
              });
              const transRaw = await callChatCompletion({
                apiConfig,
                model: apiConfig.model,
                ...transPrompt,
              });
              const transParsed = parseModelJSON(transRaw);
              if (typeof transParsed?.translated !== "string" || !transParsed.translated.trim()) {
                throw new Error(
                  `Invalid translation response for segment ${job.segment_index} (${language_code})`
                );
              }
              if (
                !isVerifiedLanguageMatch(transParsed.verified_language, {
                  language_code,
                  language_name,
                  from_language: config.from_language,
                })
              ) {
                throw new Error(
                  `verified_language mismatch on segment ${job.segment_index} (${language_code}): expected '${language_name}', got ${JSON.stringify(transParsed.verified_language)}`
                );
              }
              if (
                looksUntranslatedProse(job.segment_content, transParsed.translated, {
                  fromLanguage: config.from_language,
                  targetLanguageName: language_name,
                })
              ) {
                throw new Error(
                  `Untranslated output detected on segment ${job.segment_index} (${language_code}): output is identical to ${config.from_language} source`
                );
              }
              const ph = comparePlaceholders(job.segment_content, transParsed.translated);
              if (!ph.ok) {
                throw new Error(
                  `Placeholder mismatch on segment ${job.segment_index} (${language_code}): missing=${JSON.stringify(ph.missing)} extra=${JSON.stringify(ph.extra)}`
                );
              }

              saveMarkdownJobResult(db, {
                jobId: job.id,
                languageCode: language_code,
                translatedContent: transParsed.translated,
                extractedTerms,
                localizedTerms,
                expectedLanguageCodes: expectedCodes,
              });

              await writeLog("translation.jsonl", {
                mode: "markdown",
                job_id: job.id,
                segment_index: job.segment_index,
                language_code,
                model: apiConfig.model,
                attempt,
                status: "ok",
                duration_ms: Date.now() - t0Trans,
                verified_language: transParsed.verified_language,
              });
            } catch (err) {
              await writeLog("translation.jsonl", {
                mode: "markdown",
                job_id: job.id,
                segment_index: job.segment_index,
                language_code,
                model: apiConfig.model,
                attempt,
                status: "error",
                duration_ms: Date.now() - t0Trans,
                error: err.message,
              });
              throw err;
            }
          }
        } else {
          // JSON mode: per-unit translation with immediate structural & placeholder verification
          const originalValue = JSON.parse(job.value_content);
          const sourceAllowsOverEscape = hasOverEscaping(job.value_content);

          for (const { language_code, language_name } of missingLangs) {
            const experts = context.expertsByLanguage?.[language_code]?.experts || [];
            const t0Trans = Date.now();
            try {
              const jsonPrompt = buildJsonTranslationPrompt({
                keyName: job.key_name,
                valueContent: job.value_content,
                valueType: job.value_type,
                analysis: context.analysis,
                experts,
                languageName: language_name,
                languageCode: language_code,
                sourceLanguage: config.from_language,
                authorVoice: config.author_voice,
                glossary: context.glossary,
              });
              const raw = await callChatCompletion({
                apiConfig,
                model: apiConfig.model,
                ...jsonPrompt,
              });
              const parsed = parseModelJSON(raw, { sanitize: !sourceAllowsOverEscape });
              if (!Object.prototype.hasOwnProperty.call(parsed, "translated")) {
                throw new Error(`Response missing 'translated' field for key '${job.key_name}'`);
              }
              const rawSerialized = JSON.stringify(parsed.translated);
              const serialized = sourceAllowsOverEscape
                ? rawSerialized
                : sanitizeEscaping(rawSerialized);
              const reparsed = JSON.parse(serialized);

              const findings = compareJsonStructure(originalValue, reparsed, job.key_name);
              if (findings.length > 0) {
                throw new Error(
                  `JSON structure mismatch on '${job.key_name}' (${language_code}): ${JSON.stringify(findings)}`
                );
              }

              const phFindings = compareJsonPlaceholders(originalValue, reparsed, job.key_name);
              if (phFindings.length > 0) {
                throw new Error(
                  `Placeholder mismatch on '${job.key_name}' (${language_code}): ${JSON.stringify(phFindings)}`
                );
              }

              saveJsonJobResult(db, {
                jobId: job.id,
                languageCode: language_code,
                translatedValue: serialized,
                expectedLanguageCodes: expectedCodes,
              });

              await writeLog("translation.jsonl", {
                mode: "json",
                job_id: job.id,
                job_index: job.job_index,
                key_name: job.key_name,
                language_code,
                model: apiConfig.model,
                attempt,
                status: "ok",
                duration_ms: Date.now() - t0Trans,
              });
            } catch (err) {
              await writeLog("translation.jsonl", {
                mode: "json",
                job_id: job.id,
                job_index: job.job_index,
                key_name: job.key_name,
                language_code,
                model: apiConfig.model,
                attempt,
                status: "error",
                duration_ms: Date.now() - t0Trans,
                error: err.message,
              });
              throw err;
            }
          }
        }
      } catch (err) {
        markJobFailed(db, config.mode, job.id, err.message);
        throw err;
      }
    };

    const batchRes = await runBatch({
      jobs,
      processor,
      concurrency: effectiveConcurrency,
      maxRetries,
      onProgress,
    });

    return {
      completed: batchRes.completed.length,
      failed: batchRes.failed.length,
      total: jobs.length,
      errors: batchRes.failed.map((f) => ({
        job_id: f.job.id,
        error: f.error?.message || String(f.error),
      })),
    };
  } finally {
    db.close();
  }
};

/**
 * Run all remaining pipeline steps end-to-end via the OpenAI-compatible API runner,
 * gating every step cleanly through status.json and logging every stage to `<workDir>/logs/`.
 */
export const runApiPipeline = async (
  workDir,
  {
    apiConfig: apiOverrides = {},
    concurrency = null,
    maxRetries = DEFAULT_MAX_RETRIES,
    onStep = null,
    onProgress = null,
  } = {}
) => {
  const apiConfig = resolveApiConfig(apiOverrides);
  const { workDir: resolved, config, status } = await loadRun(workDir);
  const writeLog = await createStageLogger(resolved);
  const stepResults = [];

  // Fail fast if any step is already locked in `failed` state (3-strike lockout)
  const failedTasks = STEPS_BY_MODE[config.mode].filter(
    (s) => status.tasks[s]?.state === "failed"
  );
  if (failedTasks.length > 0) {
    await writeLog("api-run.jsonl", {
      step: failedTasks[0],
      phase: "error",
      reason: "task-failed",
      failedTasks,
    });
    return {
      ok: false,
      reason: "task-failed",
      failedStep: failedTasks[0],
      failedTasks,
      mode: config.mode,
      workDir: resolved,
      stepResults,
    };
  }

  const logStep = async (step, phase, info = {}) => {
    await writeLog("api-run.jsonl", { step, phase, ...info });
    if (onStep) onStep({ step, phase, ...info });
  };

  // 1. Analyze
  if (status.tasks.analyze.state === "pending") {
    const t0 = Date.now();
    await logStep("analyze", "start", { model: apiConfig.model });
    try {
      const { prompts } = await buildStepPrompts(resolved, "analyze");
      const raw = await callChatCompletion({
        apiConfig,
        model: apiConfig.model,
        ...prompts[0],
      });
      await submitArtifact(resolved, "analyze", raw);
      const gate = await gateStep(resolved, "analyze");
      stepResults.push({ step: "analyze", gate });
      await logStep("analyze", "done", { ok: gate.ok, duration_ms: Date.now() - t0 });
      if (!gate.ok) return { ok: false, failedStep: "analyze", stepResults };
    } catch (err) {
      await logStep("analyze", "error", { duration_ms: Date.now() - t0, error: err.message });
      throw err;
    }
  }

  // 2. Experts
  if (status.tasks.experts.state === "pending") {
    const t0 = Date.now();
    await logStep("experts", "start", { model: apiConfig.model });
    try {
      const { prompts } = await buildStepPrompts(resolved, "experts");
      const expertsByLanguage = {};
      for (const p of prompts) {
        const raw = await callChatCompletion({
          apiConfig,
          model: apiConfig.model,
          system: p.system,
          user: p.user,
        });
        expertsByLanguage[p.language_code] = parseModelJSON(raw);
      }
      await submitArtifact(resolved, "experts", expertsByLanguage);
      const gate = await gateStep(resolved, "experts");
      stepResults.push({ step: "experts", gate });
      await logStep("experts", "done", { ok: gate.ok, duration_ms: Date.now() - t0 });
      if (!gate.ok) return { ok: false, failedStep: "experts", stepResults };
    } catch (err) {
      await logStep("experts", "error", { duration_ms: Date.now() - t0, error: err.message });
      throw err;
    }
  }

  // 3. Glossary (optional)
  if (status.tasks.glossary.state === "pending") {
    const t0 = Date.now();
    await logStep("glossary", "start", { model: apiConfig.model });
    try {
      const { prompts } = await buildStepPrompts(resolved, "glossary");
      const raw = await callChatCompletion({
        apiConfig,
        model: apiConfig.model,
        ...prompts[0],
      });
      await submitArtifact(resolved, "glossary", raw);
      const gate = await gateStep(resolved, "glossary");
      stepResults.push({ step: "glossary", gate });
      await logStep("glossary", "done", { ok: gate.ok, duration_ms: Date.now() - t0 });
      if (!gate.ok) return { ok: false, failedStep: "glossary", stepResults };
    } catch (err) {
      await logStep("glossary", "error", { duration_ms: Date.now() - t0, error: err.message });
      throw err;
    }
  }

  // 4. Prepare (deterministic)
  if (status.tasks.prepare.state === "pending") {
    const t0 = Date.now();
    await logStep("prepare", "start");
    const prep = await prepareRun(resolved);
    const gate = await gateStep(resolved, "prepare");
    stepResults.push({ step: "prepare", prep, gate });
    await logStep("prepare", "done", { ok: gate.ok, duration_ms: Date.now() - t0, ...prep });
    if (!gate.ok) return { ok: false, failedStep: "prepare", stepResults };
  }

  // 5. Translate (high-concurrency SQLite batch)
  if (status.tasks.translate.state === "pending") {
    const t0 = Date.now();
    await logStep("translate", "start", { model: apiConfig.model, fastModel: apiConfig.fastModel });
    const trans = await runApiTranslateJobs(resolved, {
      apiConfig,
      concurrency,
      maxRetries,
      onProgress,
    });
    const gate = await gateStep(resolved, "translate");
    stepResults.push({ step: "translate", trans, gate });
    await logStep("translate", "done", {
      ok: gate.ok,
      duration_ms: Date.now() - t0,
      completed: trans.completed,
      failed: trans.failed,
      total: trans.total,
    });
    if (!gate.ok) return { ok: false, failedStep: "translate", stepResults };
  }

  // 6. Assemble & Verify (deterministic)
  if (status.tasks.assemble.state === "pending") {
    const t0 = Date.now();
    await logStep("assemble", "start");
    const assembled = await assembleRun(resolved);
    const gate = await gateStep(resolved, "assemble");
    stepResults.push({ step: "assemble", assembled, gate });
    await logStep("assemble", "done", {
      ok: gate.ok,
      duration_ms: Date.now() - t0,
      hasGaps: assembled.hasGaps,
      fileCount: assembled.files.length,
    });
    if (!gate.ok) return { ok: false, failedStep: "assemble", stepResults };
  }

  return {
    ok: true,
    mode: config.mode,
    workDir: resolved,
    stepResults,
  };
};
