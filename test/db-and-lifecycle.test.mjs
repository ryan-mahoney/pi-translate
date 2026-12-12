import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assembleRun,
  buildStepPrompts,
  claimBatch,
  gateStep,
  getNextStep,
  getStatus,
  initRun,
  prepareRun,
  saveBatchResults,
  submitArtifact,
} from "../src/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const makeExperts = (codes) => {
  const out = {};
  for (const [code, lang] of codes) {
    out[code] = {
      language: lang,
      experts: [
        { name: `Expert One (${code})`, known_for: "Author of widely read engineering books", region: "Madrid" },
        { name: `Expert Two (${code})`, known_for: "Principal systems architect and speaker", region: "Mexico City" },
        { name: `Expert Three (${code})`, known_for: "Professor of software engineering and design", region: "Buenos Aires" },
      ],
    };
  }
  return out;
};

test("full Pi-subagent lifecycle for Markdown (init -> analyze -> experts -> glossary -> prepare -> batch -> assemble)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-md-"));
  try {
    const workDir = path.join(tmpDir, "work");
    const outDir = path.join(tmpDir, "out");
    const sampleMd = path.join(REPO_ROOT, "examples/sample-article.md");

    await initRun({
      sourceFile: sampleMd,
      toLanguages: "es:Spanish,fr:French",
      voice: "Friendly and concise",
      workDir,
      outDir,
    });

    // Step 1: analyze
    let next = await getNextStep(workDir);
    assert.equal(next.step, "analyze");
    const analyzePrompts = await buildStepPrompts(workDir, "analyze");
    assert.equal(analyzePrompts.prompts.length, 1);

    await submitArtifact(workDir, "analyze", {
      title: "Domain Fluency in Software Engineering",
      source_filename: "sample-article.md",
      main_themes: ["domain fluency", "cognitive load", "outcomes vs outputs"],
      key_points: ["Domain fluency improves architectural trade-offs", "Outcomes matter more than PR count"],
      section_summaries: [
        { section: "Domain Fluency", summary: "Explains why understanding customer reality lowers cognitive load." },
        { section: "Measuring Outcomes", summary: "Contrasts pull request volume against real user outcomes." },
      ],
      overall_summary: "An engineering guide explaining how domain fluency reduces cognitive load and aligns technical work with user outcomes.",
    });
    assert.equal((await gateStep(workDir, "analyze")).ok, true);

    // Step 2: experts
    next = await getNextStep(workDir);
    assert.equal(next.step, "experts");
    const expertPrompts = await buildStepPrompts(workDir, "experts");
    assert.equal(expertPrompts.prompts.length, 2);

    await submitArtifact(workDir, "experts", makeExperts([["es", "Spanish"], ["fr", "French"]]));
    assert.equal((await gateStep(workDir, "experts")).ok, true);

    // Step 3: glossary
    next = await getNextStep(workDir);
    assert.equal(next.step, "glossary");
    await submitArtifact(workDir, "glossary", {
      terms: [
        {
          source_term: "domain fluency",
          translations: { es: "dominio del negocio", fr: "maîtrise du domaine" },
          notes: "Prefer natural domain phrasing over literal 'fluidez de dominio'",
        },
      ],
    });
    assert.equal((await gateStep(workDir, "glossary")).ok, true);

    // Step 4: prepare
    next = await getNextStep(workDir);
    assert.equal(next.step, "prepare");
    const prep = await prepareRun(workDir);
    assert.ok(prep.totalJobs >= 6);
    assert.ok(prep.passthroughJobs >= 2); // frontmatter + code block
    assert.equal((await gateStep(workDir, "prepare")).ok, true);

    // Step 5: translate via disjoint parallel batch claims + stale reset
    next = await getNextStep(workDir);
    assert.equal(next.step, "translate");

    const batch1 = await claimBatch(workDir, { size: 2 });
    const batch2 = await claimBatch(workDir, { size: 10 });
    assert.equal(batch1.jobs.length, 2);
    assert.ok(batch2.jobs.length >= 1);
    // Disjoint job IDs
    const ids1 = new Set(batch1.jobs.map((j) => j.job_id));
    for (const j of batch2.jobs) assert.equal(ids1.has(j.job_id), false);

    // Simulate interrupted worker on batch2 -> resetStale reclaims it
    const save1 = await saveBatchResults(workDir, {
      results: batch1.jobs.flatMap((j) =>
        j.missing_languages.map((lang) => ({
          job_id: j.job_id,
          language_code: lang,
          translated: `[${lang}] ${j.segment_content}`,
          extracted_terms: [{ term: "domain fluency", definition: "Practical grasp of the business." }],
          localized_terms: [{ original_term: "domain fluency", localized_term: lang === "es" ? "dominio del negocio" : "maîtrise du domaine", context: "glossary" }],
        }))
      ),
    });
    assert.equal(save1.ok, true);

    const reclaimed = await claimBatch(workDir, { size: 10, resetStale: true });
    assert.equal(reclaimed.resetStaleCount, batch2.jobs.length);
    assert.equal(reclaimed.jobs.length, batch2.jobs.length);

    const save2 = await saveBatchResults(workDir, {
      results: reclaimed.jobs.flatMap((j) =>
        j.missing_languages.map((lang) => ({
          job_id: j.job_id,
          language_code: lang,
          translated: `[${lang}] ${j.segment_content}`,
        }))
      ),
    });
    assert.equal(save2.ok, true);
    assert.equal(save2.stats.complete, save2.stats.total);

    assert.equal((await gateStep(workDir, "translate")).ok, true);

    // Step 6: assemble
    next = await getNextStep(workDir);
    assert.equal(next.step, "assemble");
    const assembled = await assembleRun(workDir);
    assert.equal(assembled.hasGaps, false);
    assert.equal(assembled.files.length, 2);
    assert.equal(assembled.copiedTo.length, 2);

    const assembleGate = await gateStep(workDir, "assemble");
    assert.equal(assembleGate.ok, true);

    const doneNext = await getNextStep(workDir);
    assert.equal(doneNext.complete, true);

    const esOut = await readFile(path.join(outDir, "sample-article-es.md"), "utf8");
    assert.ok(esOut.includes("export function calculateCycleTime"));
    assert.ok(esOut.includes("[^1]"));
    assert.ok(esOut.includes("https://example.com/field-guide"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("JSON lifecycle supports --glossary import, rejects mutated keys on batch save, and assembles cleanly", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-json-"));
  try {
    const workDir = path.join(tmpDir, "work");
    const glossaryFile = path.join(tmpDir, "shared-glossary.json");
    await writeFile(
      glossaryFile,
      JSON.stringify({
        terms: [{ source_term: "dashboard", translations: { es: "panel de control" } }],
      })
    );

    const sampleJson = path.join(REPO_ROOT, "examples/sample-locales.json");
    await initRun({
      sourceFile: sampleJson,
      toLanguages: "es:Spanish",
      glossaryPath: glossaryFile,
      maxChunkBytes: 220, // Force smart chunking on features array
      workDir,
    });

    const st = await getStatus(workDir);
    assert.equal(st.status.tasks.glossary.state, "done");

    await submitArtifact(workDir, "analyze", {
      domain: "developer tools",
      main_themes: ["reliability", "localization", "developer experience"],
      key_concepts: ["dashboard", "reviews", "locales"],
      overall_summary: "UI locale strings for a software engineering platform landing page and dashboard.",
    });
    assert.equal((await gateStep(workDir, "analyze")).ok, true);

    await submitArtifact(workDir, "experts", makeExperts([["es", "Spanish"]]));
    assert.equal((await gateStep(workDir, "experts")).ok, true);

    // Glossary already done, so next skips straight to prepare!
    assert.equal((await getNextStep(workDir)).step, "prepare");
    const prep = await prepareRun(workDir);
    assert.ok(prep.passthroughJobs >= 1); // meta has zero strings!
    assert.equal((await gateStep(workDir, "prepare")).ok, true);

    const claimed = await claimBatch(workDir, { size: 50 });
    assert.ok(claimed.jobs.length >= 3);

    // Attempt to save a bad translation that renames a key -> must be rejected immediately!
    const heroJob = claimed.jobs.find((j) => j.key_name === "hero");
    const badSave = await saveBatchResults(workDir, {
      results: [
        {
          job_id: heroJob.job_id,
          language_code: "es",
          translated: { titular: "BAD KEY NAME", subheadline: "x", cta: "y" },
        },
      ],
    });
    assert.equal(badSave.ok, false);
    assert.equal(badSave.rejectedCount, 1);

    // Now save valid translations preserving all keys, numbers, booleans, and placeholders
    const translateVal = (v) => {
      if (typeof v === "string") return `[ES] ${v}`;
      if (Array.isArray(v)) return v.map(translateVal);
      if (v && typeof v === "object") {
        return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, translateVal(val)]));
      }
      return v;
    };

    const goodSave = await saveBatchResults(workDir, {
      results: claimed.jobs.map((j) => ({
        job_id: j.job_id,
        language_code: "es",
        translated: translateVal(JSON.parse(j.value_content)),
      })),
    });
    assert.equal(goodSave.ok, true);
    assert.equal((await gateStep(workDir, "translate")).ok, true);

    const assembled = await assembleRun(workDir);
    assert.equal(assembled.hasGaps, false);
    assert.equal((await gateStep(workDir, "assemble")).ok, true);

    const esJson = JSON.parse(await readFile(assembled.files[0].path, "utf8"));
    assert.equal(esJson.meta.version, 2);
    assert.equal(esJson.meta.public, true);
    assert.equal(esJson.meta.deprecatedAt, null);
    assert.equal(esJson.features.length, 2);
    assert.equal(esJson.features[0].id, 101);
    assert.ok(esJson.hero.headline.startsWith("[ES] "));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
