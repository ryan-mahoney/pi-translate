import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initRun, runApiPipeline, getNextStep } from "../src/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Local mock OpenAI-compatible server that inspects prompts and returns realistic
 * schema-compliant responses for all 6 pipeline stages + Markdown 3-stage pipeline!
 */
const startMockLlmServer = async ({ failFirstTranslationOnce = false } = {}) => {
  let calls = [];
  let failedOnce = false;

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

      let reply;

      if (sys.includes("extracts structured summaries from written works")) {
        reply = {
          title: "Domain Fluency in Software Engineering",
          source_filename: "sample-article.md",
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
            { name: `Dr. Elena Navarro (${lang})`, known_for: "Software engineering researcher and author", region: "Madrid" },
            { name: `Carlos Mendoza (${lang})`, known_for: "Distributed systems architect and conference speaker", region: "Mexico City" },
            { name: `Lucia Fernandez (${lang})`, known_for: "Technical writer and localization specialist", region: "Buenos Aires" },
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
        reply = {
          translated: `[${lang}] ${seg}`,
          verified_language: lang,
        };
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

test("API runner executes full 6-stage Markdown pipeline with fast/main model split and retries", async () => {
  const mock = await startMockLlmServer({ failFirstTranslationOnce: true });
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

    // Confirm fastModel was actually used for Stage A/B and main model for Stage C
    const calls = mock.getCalls();
    assert.ok(calls.some((c) => c.model === "fast-model"));
    assert.ok(calls.some((c) => c.model === "main-model"));

    const esContent = await readFile(path.join(outDir, "sample-article-es.md"), "utf8");
    assert.ok(esContent.includes("[Spanish] # Domain Fluency"));
    assert.ok(esContent.includes("export function calculateCycleTime"));
    assert.ok(!esContent.includes("[Spanish] export function"));
  } finally {
    await mock.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("API runner executes full 6-stage JSON pipeline with smart chunking and structural preservation", async () => {
  const mock = await startMockLlmServer();
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-api-json-"));
  try {
    const workDir = path.join(tmpDir, "work");
    const outDir = path.join(tmpDir, "out");
    await initRun({
      sourceFile: path.join(REPO_ROOT, "examples/sample-locales.json"),
      toLanguages: "es:Spanish,fr:French",
      maxChunkBytes: 250,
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

    const frJson = JSON.parse(
      await readFile(path.join(outDir, "sample-locales-fr.json"), "utf8")
    );
    assert.equal(frJson.meta.version, 2);
    assert.equal(frJson.meta.public, true);
    assert.equal(frJson.meta.deprecatedAt, null);
    assert.equal(frJson.features.length, 2);
    assert.equal(frJson.features[1].id, 102);
    assert.ok(frJson.hero.cta.startsWith("[French] "));
  } finally {
    await mock.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
