import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  gateStep,
  getNextStep,
  initRun,
  prepareRun,
  runApiPipeline,
  runApiTranslateJobs,
  submitArtifact,
  verifyRun,
} from "../src/index.mjs";
import { openWorkdirDB, saveMarkdownJobResult } from "../src/db.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Local mock OpenAI-compatible server that inspects prompts and returns realistic
 * schema-compliant responses for all 6 pipeline stages + Markdown 3-stage pipeline!
 */
const startMockLlmServer = async ({
  failFirstTranslationOnce = false,
  badVerifiedLanguageOnce = false,
  failTermExtractionOnce = false,
  alwaysStatus = null,
} = {}) => {
  let calls = [];
  let failedOnce = false;
  let badLangOnce = false;
  let failedTermOnce = false;

  const translateJsonValue = (val, lang) => {
    if (typeof val === "string") return `[${lang}] ${val}`;
    if (Array.isArray(val)) return val.map((item) => translateJsonValue(item, lang));
    if (val && typeof val === "object") {
      return Object.fromEntries(
        Object.entries(val).map(([k, v]) => [k, translateJsonValue(v, lang)])
      );
    }
    return val;
  };

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      const sys = parsed.messages?.[0]?.content || "";
      const usr = parsed.messages?.[1]?.content || "";
      calls.push({ model: parsed.model, sys: sys.slice(0, 80) });

      if (alwaysStatus) {
        res.writeHead(alwaysStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `forced ${alwaysStatus}` }));
        return;
      }

      let reply;

      if (sys.includes("extracts structured summaries from written works")) {
        const fnMatch = usr.match(/DOCUMENT START \(([^)]+)\)/);
        reply = {
          title: "Domain Fluency in Software Engineering",
          source_filename: fnMatch ? fnMatch[1] : "sample-article.md",
          main_themes: ["domain fluency", "cognitive load", "outcomes vs outputs"],
          key_points: ["Domain fluency improves trade-offs", "Outcomes beat PR counts"],
          section_summaries: [
            { section: "Domain Fluency", summary: "Explains domain fluency and cognitive load." },
            { section: "Measuring Outcomes", summary: "Explains why outcomes beat raw output counts." },
          ],
          overall_summary: "This article explains how software engineers use domain fluency to reduce cognitive load and deliver real outcomes.",
        };
      } else if (sys.includes("identifies the domain, themes, and key concepts of structured JSON")) {
        reply = {
          domain: "developer tools",
          main_themes: ["reliability", "localization", "team productivity"],
          key_concepts: ["dashboard", "reviews", "locale preservation"],
          overall_summary: "Structured UI copy and metadata for a software engineering product landing page and dashboard.",
        };
      } else if (sys.includes("real, verifiable thought leaders")) {
        const langMatch = usr.match(/Target Language:\s*(.+)/);
        const lang = langMatch ? langMatch[1].trim() : "Spanish";
        reply = {
          language: lang,
          experts: [
            { name: `Dr. Elena Navarro (${lang})`, known_for: "Software engineering researcher and author", region: "Madrid", evidence: "Author of 'Arquitectura de Sistemas Modernos' (O'Reilly)" },
            { name: `Carlos Mendoza (${lang})`, known_for: "Distributed systems architect and conference speaker", region: "Mexico City", evidence: "Principal Architect at CloudScale; QCon keynote speaker" },
            { name: `Lucia Fernandez (${lang})`, known_for: "Technical writer and localization specialist", region: "Buenos Aires", evidence: "Maintainer of github.com/es-docs/style-guide" },
          ],
        };
      } else if (sys.includes("lead localization terminologist")) {
        reply = {
          terms: [
            {
              source_term: "domain fluency",
              translations: { es: "dominio del negocio", fr: "maîtrise du domaine" },
              notes: "Use consistently across sections",
            },
          ],
        };
      } else if (sys.includes("technical terminology expert")) {
        if (failTermExtractionOnce && !failedTermOnce) {
          failedTermOnce = true;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: "NOT JSON" } }] }));
          return;
        }
        reply = {
          terms: [
            { term: "domain fluency", definition: "Practical understanding of the customer's operational context." },
          ],
        };
      } else if (sys.includes("cultural and linguistic expert")) {
        const langMatch = usr.match(/appropriate\s+(.+?)\s+translations/);
        const lang = langMatch ? langMatch[1].trim() : "Spanish";
        reply = {
          localized_terms: [
            {
              original_term: "domain fluency",
              localized_term: lang === "French" ? "maîtrise du domaine" : "dominio del negocio",
              context: "Natural idiomatic term in target language",
            },
          ],
        };
      } else if (sys.includes("professional translator specializing in meaning-preserving")) {
        if (failFirstTranslationOnce && !failedOnce) {
          failedOnce = true;
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "transient error" }));
          return;
        }
        const langMatch = usr.match(/to\s+(.+?):/);
        const lang = langMatch ? langMatch[1].trim() : "Spanish";
        const segMatch = usr.match(/--- SEGMENT ---\n([\s\S]*?)\n--- END SEGMENT ---/);
        const seg = segMatch ? segMatch[1] : "";
        if (badVerifiedLanguageOnce && !badLangOnce) {
          badLangOnce = true;
          reply = {
            translated: `[${lang}] ${seg}`,
            verified_language: "English", // Deliberate wrong language to test retry!
          };
        } else {
          reply = {
            translated: `[${lang}] ${seg}`,
            verified_language: lang,
          };
        }
      } else if (sys.includes("professional JSON translator")) {
        const langMatch = usr.match(/Translate the following JSON value to\s+(.+?)\./);
        const lang = langMatch ? langMatch[1].trim() : "Spanish";
        const valMatch = usr.match(/--- VALUE TO TRANSLATE ---\n([\s\S]*?)\n--- END VALUE ---/);
        const rawVal = valMatch ? JSON.parse(valMatch[1]) : "";
        reply = {
          translated: translateJsonValue(rawVal, lang),
        };
      } else {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unhandled prompt", sys }));
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(reply) } }],
        })
      );
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    apiBase: `http://127.0.0.1:${port}/v1`,
    getCalls: () => calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

const readJsonl = async (filePath) =>
  (await readFile(filePath, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

test("API runner executes full 6-stage Markdown pipeline with fast/main model split, verified_language retries, and structured logs", async () => {
  const mock = await startMockLlmServer({
    failFirstTranslationOnce: true,
    badVerifiedLanguageOnce: true,
    failTermExtractionOnce: true,
  });
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-api-md-"));
  try {
    const workDir = path.join(tmpDir, "work");
    const outDir = path.join(tmpDir, "out");
    await initRun({
      sourceFile: path.join(REPO_ROOT, "examples/sample-article.md"),
      toLanguages: "es:Spanish,fr:French",
      workDir,
      outDir,
    });

    const result = await runApiPipeline(workDir, {
      concurrency: 4,
      apiConfig: {
        apiBase: mock.apiBase,
        apiKey: "test-key",
        model: "main-model",
        fastModel: "fast-model",
      },
    });

    assert.equal(result.ok, true);
    assert.equal((await getNextStep(workDir)).complete, true);
    assert.equal((await verifyRun(workDir)).ok, true);

    // Confirm fastModel was actually used for Stage A/B and main model for Stage C
    const calls = mock.getCalls();
    assert.ok(calls.some((c) => c.model === "fast-model"));
    assert.ok(calls.some((c) => c.model === "main-model"));

    // Confirm per-stage structured JSONL logs exist and recorded both errors and successes
    const apiRunLogs = await readJsonl(path.join(workDir, "logs/api-run.jsonl"));
    assert.ok(apiRunLogs.some((r) => r.step === "analyze" && r.phase === "done"));
    assert.ok(apiRunLogs.some((r) => r.step === "translate" && r.phase === "done"));

    const termExtLogs = await readJsonl(path.join(workDir, "logs/term-extraction.jsonl"));
    assert.ok(termExtLogs.some((r) => r.status === "error"), "Expected non-fatal Stage A error logged");
    assert.ok(termExtLogs.some((r) => r.status === "ok" && typeof r.duration_ms === "number"));

    const termLocLogs = await readJsonl(path.join(workDir, "logs/term-localization.jsonl"));
    assert.ok(termLocLogs.some((r) => r.status === "ok" && r.localized_count === 1));

    const transLogs = await readJsonl(path.join(workDir, "logs/translation.jsonl"));
    assert.ok(
      transLogs.some((r) => r.status === "error" && /verified_language/.test(r.error)),
      "Expected verified_language rejection logged and retried"
    );
    assert.ok(transLogs.some((r) => r.status === "ok" && r.verified_language === "Spanish"));

    const esContent = await readFile(path.join(outDir, "sample-article-es.md"), "utf8");
    assert.ok(esContent.includes("[Spanish] # Domain Fluency"));
    assert.ok(esContent.includes("export function calculateCycleTime"));
    assert.ok(!esContent.includes("[Spanish] export function"));
  } finally {
    await mock.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("API runner executes full 6-stage JSON pipeline on app-locales.json with smart chunking and structural preservation", async () => {
  const mock = await startMockLlmServer();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-api-json-"));
  try {
    const workDir = path.join(tmpDir, "work");
    const outDir = path.join(tmpDir, "out");
    await initRun({
      sourceFile: path.join(REPO_ROOT, "examples/app-locales.json"),
      toLanguages: "es:Spanish,fr:French",
      maxChunkBytes: 350,
      workDir,
      outDir,
    });

    const result = await runApiPipeline(workDir, {
      concurrency: 4,
      apiConfig: {
        apiBase: mock.apiBase,
        apiKey: "test-key",
        model: "main-model",
        fastModel: "fast-model",
      },
    });

    assert.equal(result.ok, true);
    assert.equal((await getNextStep(workDir)).complete, true);
    assert.equal((await verifyRun(workDir)).ok, true);

    const frJson = JSON.parse(
      await readFile(path.join(outDir, "app-locales-fr.json"), "utf8")
    );
    assert.equal(frJson.meta.version, 3);
    assert.equal(frJson.meta.rtl, false);
    assert.equal(frJson.meta.deprecatedKeys, null);
    assert.deepEqual(frJson.meta.translators, []);
    assert.deepEqual(frJson.notifications.channels, {});
    assert.equal(frJson.dashboard.widgets.length, 3);
    assert.ok(frJson["auth.login.title"].startsWith("[French] "));
    assert.ok(frJson.errors["404"].startsWith("[French] "));
  } finally {
    await mock.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("API runner fails fast on locked 'failed' steps, does not retry HTTP 401, and completes already-translated resumed jobs", async () => {
  const mock401 = await startMockLlmServer({ alwaysStatus: 401 });
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-api-edge-"));
  try {
    // 1. Non-retryable 401 must fail after exactly 1 HTTP call (not 4)
    const w1 = path.join(tmpDir, "w1");
    await initRun({
      sourceFile: path.join(REPO_ROOT, "examples/sample-article.md"),
      toLanguages: "es:Spanish",
      skipGlossary: true,
      workDir: w1,
    });
    await assert.rejects(
      () =>
        runApiPipeline(w1, {
          apiConfig: { apiBase: mock401.apiBase, apiKey: "bad", model: "m" },
        }),
      /HTTP 401/
    );
    assert.equal(mock401.getCalls().length, 1, "401 must not be retried");

    // 2. Locked 'failed' step must return { ok: false, reason: "task-failed" } instead of ok: true
    await gateStep(w1, "analyze");
    await gateStep(w1, "analyze");
    await gateStep(w1, "analyze");
    const lockedRes = await runApiPipeline(w1, {
      apiConfig: { apiBase: mock401.apiBase, apiKey: "bad", model: "m" },
    });
    assert.equal(lockedRes.ok, false);
    assert.equal(lockedRes.reason, "task-failed");
    assert.equal(lockedRes.failedStep, "analyze");

    // 3. Resume edge case: job whose results already exist in DB gets marked complete without LLM calls
    const w2 = path.join(tmpDir, "w2");
    await initRun({
      sourceFile: path.join(REPO_ROOT, "examples/sample-article.md"),
      toLanguages: "es:Spanish",
      skipGlossary: true,
      workDir: w2,
    });
    await submitArtifact(w2, "analyze", {
      title: "Domain Fluency",
      source_filename: "sample-article.md",
      main_themes: ["domain fluency"],
      key_points: ["Point"],
      section_summaries: [],
      overall_summary: "An article explaining domain fluency and software engineering outcomes.",
    });
    await gateStep(w2, "analyze");
    await submitArtifact(w2, "experts", {
      es: {
        language: "Spanish",
        experts: [
          { name: "Ana Perez", known_for: "Software engineering author", region: "Spain", evidence: "Author of 'Ingeniería Práctica' (2023)" },
          { name: "Luis Gomez", known_for: "Distributed systems architect", region: "Mexico", evidence: "Staff Engineer at Mercado Libre; KubeCon speaker" },
          { name: "Sofia Ruiz", known_for: "Computer science professor", region: "Argentina", evidence: "Professor at Universidad de Buenos Aires (dc.uba.ar)" },
        ],
      },
    });
    await gateStep(w2, "experts");
    await prepareRun(w2);
    await gateStep(w2, "prepare");

    // Pre-populate all results but leave one job status = 'pending' (simulating mid-crash resume)
    const db = await openWorkdirDB(w2);
    try {
      const pendingJobs = db
        .prepare(`SELECT * FROM translation_jobs WHERE status = 'pending'`)
        .all();
      for (const j of pendingJobs) {
        saveMarkdownJobResult(db, {
          jobId: j.id,
          languageCode: "es",
          translatedContent: `[es] ${j.segment_content}`,
          expectedLanguageCodes: ["es"],
        });
      }
      // Force one job back to 'pending' while keeping its 'es' result row intact
      db.prepare(`UPDATE translation_jobs SET status = 'pending' WHERE id = ?`).run(
        pendingJobs[0].id
      );
    } finally {
      db.close();
    }

    const callsBefore = mock401.getCalls().length;
    const resumeRes = await runApiTranslateJobs(w2, {
      apiConfig: { apiBase: mock401.apiBase, apiKey: "bad", model: "m" },
    });
    assert.equal(resumeRes.completed, 1);
    assert.equal(resumeRes.failed, 0);
    assert.equal(mock401.getCalls().length, callsBefore, "No LLM calls needed when all langs already saved");
    assert.equal((await gateStep(w2, "translate")).ok, true);
  } finally {
    await mock401.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
