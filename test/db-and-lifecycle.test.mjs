import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
  resetRun,
  saveBatchResults,
  submitArtifact,
  verifyRun,
} from "../src/index.mjs";
import { dirExists, fileExists } from "../src/fs-utils.mjs";
import { markJobFailed, openWorkdirDB } from "../src/db.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const makeExperts = (codes) => {
  const out = {};
  for (const [code, lang] of codes) {
    out[code] = {
      language: lang,
      experts: [
        { name: `Expert One (${code})`, known_for: "Author of widely read engineering books", region: "Madrid", evidence: "Author of 'Diseño de Sistemas' (2022)" },
        { name: `Expert Two (${code})`, known_for: "Principal systems architect and speaker", region: "Mexico City", evidence: "Principal Architect at Nubank; QCon speaker" },
        { name: `Expert Three (${code})`, known_for: "Professor of software engineering and design", region: "Buenos Aires", evidence: "Professor at Universidad de Buenos Aires" },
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
    const ids1 = new Set(batch1.jobs.map((j) => j.job_id));
    for (const j of batch2.jobs) assert.equal(ids1.has(j.job_id), false);

    // Reject bad verified_language and untranslated prose on batch save
    const badVerified = await saveBatchResults(workDir, {
      results: [
        {
          job_id: batch1.jobs[0].job_id,
          language_code: "es",
          translated: "[es] # Dominio del negocio",
          verified_language: "English",
        },
      ],
    });
    assert.equal(badVerified.ok, false);
    assert.match(badVerified.rejected[0].error, /verified_language/);

    const untranslated = await saveBatchResults(workDir, {
      results: [
        {
          job_id: batch1.jobs[1].job_id,
          language_code: "es",
          translated: batch1.jobs[1].segment_content,
          verified_language: "Spanish",
        },
      ],
    });
    assert.equal(untranslated.ok, false);
    assert.match(untranslated.rejected[0].error, /untranslated/i);

    // Simulate interrupted worker on batch2 -> resetStale reclaims it
    const save1 = await saveBatchResults(workDir, {
      results: batch1.jobs.flatMap((j) =>
        j.missing_languages.map((lang) => ({
          job_id: j.job_id,
          language_code: lang,
          verified_language: lang === "es" ? "Spanish" : "French",
          translated: `[${lang}] ${j.segment_content}`,
          extracted_terms: [{ term: "domain fluency", definition: "Practical grasp of the business." }],
          localized_terms: [{ original_term: "domain fluency", localized_term: lang === "es" ? "dominio del negocio" : "maîtrise du domaine", context: "glossary" }],
        }))
      ),
    });
    assert.equal(save1.ok, true);

    // Incomplete assemble must NOT copy partial files into outDir
    const partialAssemble = await assembleRun(workDir);
    assert.equal(partialAssemble.hasGaps, true);
    assert.equal(partialAssemble.copiedTo.length, 0);
    assert.equal(await fileExists(path.join(outDir, "sample-article-es.md")), false);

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
    assert.equal((await verifyRun(workDir)).ok, true);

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

test("batch save spares short identical headings/labels and MDX imports while rejecting dropped placeholders", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-mdx-save-"));
  try {
    const workDir = path.join(tmpDir, "work");
    const mdxPath = path.join(tmpDir, "doc.mdx");
    await writeFile(
      mdxPath,
      [
        'import { Callout, Tabs, Tab, ApiBadge } from "@northwind/docs-components";',
        "",
        "# Kubernetes",
        "",
        "Welcome back, {{userName}} — you have {count} pending alerts.",
        "",
      ].join("\n"),
      "utf8"
    );

    await initRun({
      sourceFile: mdxPath,
      toLanguages: "es:Spanish",
      skipGlossary: true,
      workDir,
    });
    await submitArtifact(workDir, "analyze", {
      title: "Kubernetes",
      source_filename: "doc.mdx",
      main_themes: ["kubernetes"],
      key_points: ["Short heading"],
      section_summaries: [],
      overall_summary: "Short MDX document testing identical import statements, short titles, and placeholders.",
    });
    await gateStep(workDir, "analyze");
    await submitArtifact(workDir, "experts", makeExperts([["es", "Spanish"]]));
    await gateStep(workDir, "experts");
    await prepareRun(workDir);
    await gateStep(workDir, "prepare");

    const claimed = await claimBatch(workDir, { size: 10 });
    assert.equal(claimed.jobs.length, 3);

    // 1. Identical MDX import and short heading "Kubernetes" MUST be accepted; dropped placeholder MUST be rejected
    const save = await saveBatchResults(workDir, {
      results: [
        {
          job_id: claimed.jobs[0].job_id,
          language_code: "es",
          verified_language: "Spanish",
          translated: claimed.jobs[0].segment_content, // MDX import unchanged
        },
        {
          job_id: claimed.jobs[1].job_id,
          language_code: "es",
          verified_language: "Spanish",
          translated: claimed.jobs[1].segment_content, // "# Kubernetes" unchanged
        },
        {
          job_id: claimed.jobs[2].job_id,
          language_code: "es",
          verified_language: "Spanish",
          translated: "Bienvenido, {{nombreUsuario}} — tienes alertas pendientes.", // dropped {count} & renamed {{userName}}
        },
      ],
    });
    assert.equal(save.ok, false);
    assert.equal(save.savedCount, 2);
    assert.equal(save.rejectedCount, 1);
    assert.match(save.rejected[0].error, /Placeholder mismatch/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("JSON lifecycle supports --glossary import, rejects mutated keys & placeholders on batch save, and assembles cleanly", async () => {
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
    const badKeySave = await saveBatchResults(workDir, {
      results: [
        {
          job_id: heroJob.job_id,
          language_code: "es",
          translated: { titular: "BAD KEY NAME", subheadline: "x", cta: "y" },
        },
      ],
    });
    assert.equal(badKeySave.ok, false);
    assert.equal(badKeySave.rejectedCount, 1);

    // Attempt to save a bad translation that mutates placeholders -> must be rejected immediately!
    const badPlaceholderSave = await saveBatchResults(workDir, {
      results: [
        {
          job_id: heroJob.job_id,
          language_code: "es",
          translated: {
            headline: "Despliega software confiable",
            subheadline: "Bienvenido, {{usuario}} — tienes revisiones.",
            cta: "Abrir panel",
          },
        },
      ],
    });
    assert.equal(badPlaceholderSave.ok, false);
    assert.match(badPlaceholderSave.rejected[0].error, /Placeholder mismatch/);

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

test("initRun validates inputs atomically without leaving partial workdirs and rejects unsafe language codes", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-initval-"));
  try {
    const sampleMd = path.join(REPO_ROOT, "examples/sample-article.md");

    // 1. Missing glossary file must fail BEFORE creating workDir
    const w1 = path.join(tmpDir, "w1");
    await assert.rejects(
      () =>
        initRun({
          sourceFile: sampleMd,
          toLanguages: "es:Spanish",
          glossaryPath: path.join(tmpDir, "does-not-exist.json"),
          workDir: w1,
        }),
      (err) => err.reason === "glossary-missing"
    );
    assert.equal(await dirExists(w1), false);

    // 2. Duplicate language_code refused
    await assert.rejects(
      () =>
        initRun({
          sourceFile: sampleMd,
          toLanguages: "es:Spanish,es:Castilian",
          workDir: path.join(tmpDir, "w2"),
        }),
      (err) => err.reason === "invalid-languages"
    );

    // 3. Path traversal in language_code refused
    await assert.rejects(
      () =>
        initRun({
          sourceFile: sampleMd,
          toLanguages: "../../evil:Evil",
          workDir: path.join(tmpDir, "w3"),
        }),
      (err) => err.reason === "invalid-languages"
    );

    // 4. Negative maxChunkBytes refused
    await assert.rejects(
      () =>
        initRun({
          sourceFile: sampleMd,
          toLanguages: "es:Spanish",
          maxChunkBytes: -10,
          workDir: path.join(tmpDir, "w4"),
        }),
      (err) => err.reason === "invalid-config"
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("resetRun resets stale processing jobs, failed jobs, and locked steps cleanly", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-reset-"));
  try {
    const workDir = path.join(tmpDir, "work");
    await initRun({
      sourceFile: path.join(REPO_ROOT, "examples/sample-article.md"),
      toLanguages: "es:Spanish",
      skipGlossary: true,
      workDir,
    });

    // Lock analyze via 3 failures
    await gateStep(workDir, "analyze");
    await gateStep(workDir, "analyze");
    const locked = await gateStep(workDir, "analyze");
    assert.equal(locked.state, "failed");

    // Unlock via resetRun({ step: "analyze" })
    const rStep = await resetRun(workDir, { step: "analyze" });
    assert.equal(rStep.ok, true);
    assert.equal(rStep.resetStep, "analyze");
    const afterStep = await getStatus(workDir);
    assert.equal(afterStep.status.tasks.analyze.state, "pending");
    assert.equal(afterStep.status.tasks.analyze.consecutiveFailures, 0);

    // Prepare jobs, mark one processing and one failed, then reset both
    await submitArtifact(workDir, "analyze", {
      title: "Domain Fluency",
      source_filename: "sample-article.md",
      main_themes: ["domain fluency"],
      key_points: ["Point"],
      section_summaries: [],
      overall_summary: "An article explaining domain fluency and software engineering outcomes.",
    });
    await gateStep(workDir, "analyze");
    await submitArtifact(workDir, "experts", makeExperts([["es", "Spanish"]]));
    await gateStep(workDir, "experts");
    await prepareRun(workDir);
    await gateStep(workDir, "prepare");

    const claimed = await claimBatch(workDir, { size: 2 });
    const db = await openWorkdirDB(workDir);
    try {
      markJobFailed(db, "markdown", claimed.jobs[0].job_id, "boom");
    } finally {
      db.close();
    }

    const rJobs = await resetRun(workDir, { stale: true, failed: true });
    assert.equal(rJobs.resetStaleCount, 1);
    assert.equal(rJobs.resetFailedCount, 1);
    const st = await getStatus(workDir);
    assert.equal(st.db.processing, 0);
    assert.equal(st.db.failed, 0);

    // Copying workDir and running read-only status/verify must NOT leave -wal/-shm sidecars behind
    const copiedDir = path.join(tmpDir, "work-copy");
    await cp(workDir, copiedDir, { recursive: true });
    await getStatus(copiedDir);
    await verifyRun(copiedDir);
    const entries = await readdir(copiedDir);
    assert.equal(entries.includes("translation.db-wal"), false, `Unexpected -wal left behind: ${entries}`);
    assert.equal(entries.includes("translation.db-shm"), false, `Unexpected -shm left behind: ${entries}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
