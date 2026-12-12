import { DEFAULT_CONCURRENCY, DEFAULT_MAX_RETRIES } from "./constants.mjs";
import {
  getCompletedLanguagesForJob,
  listRunnableJobs,
  markJobFailed,
  markJobProcessing,
  openWorkdirDB,
  resetStaleProcessing,
  runBatch,
  saveJsonJobResult,
  saveMarkdownJobResult,
} from "./db.mjs";
import { parseModelJSON, sanitizeEscaping } from "./fs-utils.mjs";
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
        const err = new Error(`HTTP ${response.status}: ${bodyText.slice(0, 300)}`);
        if (retryable && attempt < maxHttpRetries) {
          lastErr = err;
          await sleep(500 * 2 ** attempt);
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
      if (attempt < maxHttpRetries && err.name !== "SyntaxError") {
        await sleep(500 * 2 ** attempt);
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

  const db = await openWorkdirDB(resolved);
  try {
    resetStaleProcessing(db, config.mode);
    const jobs = listRunnableJobs(db, config.mode, { maxRetries });
    if (jobs.length === 0) {
      return { completed: 0, failed: 0, total: 0 };
    }

    const processor = async (job) => {
      markJobProcessing(db, config.mode, job.id);
      const doneSet = new Set(getCompletedLanguagesForJob(db, config.mode, job.id));

      try {
        if (config.mode === "markdown") {
          // Stage A: Term extraction (fast model, non-fatal on failure)
          let extractedTerms = [];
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
          } catch {
            extractedTerms = [];
          }

          for (const { language_code, language_name } of config.to_languages) {
            if (doneSet.has(language_code)) continue;
            const experts = context.expertsByLanguage?.[language_code]?.experts || [];

            // Stage B: Regional term localization (fast model, non-fatal on failure)
            let localizedTerms = [];
            if (extractedTerms.length > 0) {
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
              } catch {
                localizedTerms = [];
              }
            }

            // Stage C: Context-enriched translation with self-verification (main model)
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
              throw new Error(`Invalid translation response for segment ${job.segment_index} (${language_code})`);
            }

            saveMarkdownJobResult(db, {
              jobId: job.id,
              languageCode: language_code,
              translatedContent: transParsed.translated,
              extractedTerms,
              localizedTerms,
              expectedLanguageCodes: expectedCodes,
            });
          }
        } else {
          // JSON mode: per-unit translation with immediate structural preservation verification
          const originalValue = JSON.parse(job.value_content);
          for (const { language_code, language_name } of config.to_languages) {
            if (doneSet.has(language_code)) continue;
            const experts = context.expertsByLanguage?.[language_code]?.experts || [];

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
            const parsed = parseModelJSON(raw, { sanitize: true });
            if (!Object.prototype.hasOwnProperty.call(parsed, "translated")) {
              throw new Error(`Response missing 'translated' field for key '${job.key_name}'`);
            }
            const serialized = sanitizeEscaping(JSON.stringify(parsed.translated));
            const reparsed = JSON.parse(serialized);
            const findings = compareJsonStructure(originalValue, reparsed, job.key_name);
            if (findings.length > 0) {
              throw new Error(
                `JSON structure mismatch on '${job.key_name}' (${language_code}): ${JSON.stringify(findings)}`
              );
            }

            saveJsonJobResult(db, {
              jobId: job.id,
              languageCode: language_code,
              translatedValue: serialized,
              expectedLanguageCodes: expectedCodes,
            });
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
 * gating every step cleanly through status.json.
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
  const stepResults = [];

  const logStep = (step, phase, info = {}) => {
    if (onStep) onStep({ step, phase, ...info });
  };

  // 1. Analyze
  if (status.tasks.analyze.state === "pending") {
    logStep("analyze", "start");
    const { prompts } = await buildStepPrompts(resolved, "analyze");
    const raw = await callChatCompletion({
      apiConfig,
      model: apiConfig.model,
      ...prompts[0],
    });
    await submitArtifact(resolved, "analyze", raw);
    const gate = await gateStep(resolved, "analyze");
    stepResults.push({ step: "analyze", gate });
    logStep("analyze", "done", { ok: gate.ok });
    if (!gate.ok) return { ok: false, failedStep: "analyze", stepResults };
  }

  // 2. Experts
  if (status.tasks.experts.state === "pending") {
    logStep("experts", "start");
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
    logStep("experts", "done", { ok: gate.ok });
    if (!gate.ok) return { ok: false, failedStep: "experts", stepResults };
  }

  // 3. Glossary (optional)
  if (status.tasks.glossary.state === "pending") {
    logStep("glossary", "start");
    const { prompts } = await buildStepPrompts(resolved, "glossary");
    const raw = await callChatCompletion({
      apiConfig,
      model: apiConfig.model,
      ...prompts[0],
    });
    await submitArtifact(resolved, "glossary", raw);
    const gate = await gateStep(resolved, "glossary");
    stepResults.push({ step: "glossary", gate });
    logStep("glossary", "done", { ok: gate.ok });
    if (!gate.ok) return { ok: false, failedStep: "glossary", stepResults };
  }

  // 4. Prepare (deterministic)
  if (status.tasks.prepare.state === "pending") {
    logStep("prepare", "start");
    const prep = await prepareRun(resolved);
    const gate = await gateStep(resolved, "prepare");
    stepResults.push({ step: "prepare", prep, gate });
    logStep("prepare", "done", { ok: gate.ok, ...prep });
    if (!gate.ok) return { ok: false, failedStep: "prepare", stepResults };
  }

  // 5. Translate (high-concurrency SQLite batch)
  if (status.tasks.translate.state === "pending") {
    logStep("translate", "start");
    const trans = await runApiTranslateJobs(resolved, {
      apiConfig,
      concurrency,
      maxRetries,
      onProgress,
    });
    const gate = await gateStep(resolved, "translate");
    stepResults.push({ step: "translate", trans, gate });
    logStep("translate", "done", { ok: gate.ok, ...trans });
    if (!gate.ok) return { ok: false, failedStep: "translate", stepResults };
  }

  // 6. Assemble & Verify (deterministic)
  if (status.tasks.assemble.state === "pending") {
    logStep("assemble", "start");
    const assembled = await assembleRun(resolved);
    const gate = await gateStep(resolved, "assemble");
    stepResults.push({ step: "assemble", assembled, gate });
    logStep("assemble", "done", { ok: gate.ok, ...assembled });
    if (!gate.ok) return { ok: false, failedStep: "assemble", stepResults };
  }

  return {
    ok: true,
    mode: config.mode,
    workDir: resolved,
    stepResults,
  };
};
