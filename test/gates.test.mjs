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
  verifyRun,
} from "../src/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const sampleExperts = {
  es: {
    language: "Spanish",
    experts: [
      { name: "Ana Perez", known_for: "Author on software architecture", region: "Spain", evidence: "Author of 'Arquitectura de Software' (2023)" },
      { name: "Luis Gomez", known_for: "Principal engineer in distributed systems", region: "Mexico", evidence: "Principal Engineer at Mercado Libre; KubeCon speaker" },
      { name: "Sofia Ruiz", known_for: "Professor of computer science", region: "Argentina", evidence: "Professor at Universidad de Buenos Aires (dc.uba.ar)" },
    ],
  },
};

test("gate enforces 3-strike lockout and unlocks only with --force", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-gate-"));
  try {
    const workDir = path.join(tmpDir, "work");
    await initRun({
      sourceFile: path.join(REPO_ROOT, "examples/sample-article.md"),
      toLanguages: "es:Spanish",
      skipGlossary: true,
      workDir,
    });

    // Fail analyze 3 times (missing summary.json)
    const g1 = await gateStep(workDir, "analyze");
    assert.equal(g1.ok, false);
    assert.equal(g1.state, "pending");
    assert.equal(g1.consecutiveFailures, 1);

    const g2 = await gateStep(workDir, "analyze");
    assert.equal(g2.state, "pending");
    assert.equal(g2.consecutiveFailures, 2);

    const g3 = await gateStep(workDir, "analyze");
    assert.equal(g3.state, "failed");
    assert.equal(g3.consecutiveFailures, 3);

    // Next refuses to continue
    const next = await getNextStep(workDir);
    assert.equal(next.ok, false);
    assert.equal(next.reason, "task-failed");

    // 4th gate without --force stays locked
    const g4 = await gateStep(workDir, "analyze");
    assert.equal(g4.ok, false);
    assert.equal(g4.reason, "task-failed-locked");

    // Fix artifact and recover with --force
    await submitArtifact(workDir, "analyze", {
      title: "Domain Fluency",
      source_filename: "sample-article.md",
      main_themes: ["domain fluency", "outcomes"],
      key_points: ["Point 1"],
      section_summaries: [{ section: "Intro", summary: "Introduces domain fluency." }],
      overall_summary: "A short article about building domain fluency and measuring engineering outcomes.",
    });

    const recovered = await gateStep(workDir, "analyze", { force: true });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.state, "done");
    assert.equal(recovered.consecutiveFailures, 0);

    // Subsequent call is idempotent no-op
    const idem = await gateStep(workDir, "analyze");
    assert.equal(idem.ok, true);
    assert.equal(idem.idempotent, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("markdown-preservation gate catches dropped code blocks, passthrough frontmatter, footnote defs, placeholders, and CRLF untranslated files", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-mdgate-"));
  try {
    const workDir = path.join(tmpDir, "work");
    const srcPath = path.join(tmpDir, "crlf-doc.md");
    const srcContent = [
      "---",
      'title: "Test Doc"',
      "---",
      "",
      "# Welcome {{userName}}",
      "",
      "You have {count} items and %d alerts at [Docs](https://example.com/docs).[^1]",
      "",
      "```js",
      "console.log('keep verbatim');",
      "```",
      "",
      "[^1]: Footnote explanation.",
      "",
    ].join("\r\n");
    await writeFile(srcPath, srcContent, "utf8");

    await initRun({
      sourceFile: srcPath,
      toLanguages: "es:Spanish",
      skipGlossary: true,
      workDir,
    });
    await submitArtifact(workDir, "analyze", {
      title: "Test Doc",
      source_filename: "crlf-doc.md",
      main_themes: ["testing"],
      key_points: ["Check preservation"],
      section_summaries: [{ section: "Welcome", summary: "Greets user with placeholders." }],
      overall_summary: "A short test document exercising CRLF, code blocks, footnotes, and placeholders.",
    });
    await gateStep(workDir, "analyze");
    await submitArtifact(workDir, "experts", sampleExperts);
    await gateStep(workDir, "experts");
    await prepareRun(workDir);
    await gateStep(workDir, "prepare");

    // 1. Corrupt output missing frontmatter, code block, footnote ref/def, URL, and renaming placeholder
    await writeFile(
      path.join(workDir, "artifacts/crlf-doc-es.md"),
      "# Bienvenido {{nombreUsuario}}\n\nTienes elementos.\n"
    );
    const res = await gateStep(workDir, "assemble");
    assert.equal(res.ok, false);
    const mdCheck = res.checks.find((c) => c.name === "markdown-preservation");
    assert.equal(mdCheck.ok, false);
    assert.ok(mdCheck.findings.some((f) => f.kind === "code-block-modified"));
    assert.ok(mdCheck.findings.some((f) => f.kind === "passthrough-block-modified" && f.segment_type === "frontmatter"));
    assert.ok(mdCheck.findings.some((f) => f.kind === "missing-footnote-ref"));
    assert.ok(mdCheck.findings.some((f) => f.kind === "missing-footnote-def"));
    assert.ok(mdCheck.findings.some((f) => f.kind === "missing-link-url"));
    assert.ok(mdCheck.findings.some((f) => f.kind === "placeholder-mismatch"));

    // 2. LF copy of CRLF source must still trigger untranslated-output!
    await writeFile(
      path.join(workDir, "artifacts/crlf-doc-es.md"),
      srcContent.replace(/\r\n/g, "\n")
    );
    const ver = await verifyRun(workDir);
    assert.equal(ver.ok, false);
    const mdCheck2 = ver.checks.find((c) => c.name === "markdown-preservation");
    assert.ok(mdCheck2.findings.some((f) => f.kind === "untranslated-output"));

    // Confirm verifyRun is read-only (did not bump assemble attempts from 1)
    const st = await getStatus(workDir);
    assert.equal(st.status.tasks.assemble.attempts, 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("markdown-preservation enforces Pandoc/Typst markers when format_preset === 'pandoc-typst'", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-pandoc-gate-"));
  try {
    const workDir = path.join(tmpDir, "work");
    const pandocSample = path.join(REPO_ROOT, "examples/book-chapter-pandoc.md");

    await initRun({
      sourceFile: pandocSample,
      toLanguages: "es:Spanish",
      formatPreset: "pandoc-typst",
      skipGlossary: true,
      workDir,
    });
    await submitArtifact(workDir, "analyze", {
      title: "Chapter 4 — Feedback Loops That Scale",
      source_filename: "book-chapter-pandoc.md",
      main_themes: ["feedback loops", "CI", "code review"],
      key_points: ["Loop latency sets the pace of learning"],
      section_summaries: [{ section: "The Review Queue", summary: "Review delays reinforce larger PRs." }],
      overall_summary: "A Pandoc/Typst chapter on shortening software engineering feedback loops across review, CI, and users.",
    });
    await gateStep(workDir, "analyze");
    await submitArtifact(workDir, "experts", sampleExperts);
    await gateStep(workDir, "experts");
    await prepareRun(workDir);
    await gateStep(workDir, "prepare");

    // Translate all jobs cleanly preserving Pandoc/Typst markers
    const claimed = await claimBatch(workDir, { size: 100 });
    const save = await saveBatchResults(workDir, {
      results: claimed.jobs.map((j) => ({
        job_id: j.job_id,
        language_code: "es",
        verified_language: "Spanish",
        translated: j.segment_content
          .replace("Feedback Loops That Scale", "Ciclos de retroalimentación que escalan")
          .replace("Every engineering organization", "Cada organización de ingeniería")
          .replace("`#index[Feedback loop]`{=typst}", "`#index[Ciclo de retroalimentación]`{=typst}")
          .replace("Key idea:", "Idea clave:")
          .replace("The Review Queue", "La cola de revisión")
          .replace("Imagine two teams", "Imagina dos equipos")
          .replace("Practical levers", "Palancas prácticas")
          .replace("Agree on a review-time", "Acordar un tiempo de revisión")
          .replace("Median review latency", "La latencia mediana de revisión")
          .replace("Continuous Integration as a Contract", "La integración continua como contrato")
          .replace("A build pipeline is a promise", "Un pipeline de compilación es una promesa")
          .replace("Median CI duration", "Duración mediana de CI")
          .replace("You cannot improve", "No puedes mejorar")
          .replace("Closing the Customer Loop", "Cerrar el ciclo con el cliente")
          .replace("The slowest loop", "El ciclo más lento")
          .replace("Shortening a loop", "Acortar un ciclo")
          .replace("Further reading:", "Lecturas adicionales:")
          .replace("The three loops", "Los tres ciclos")
          .replace("See Forsgren", "Véase Forsgren")
          .replace("This chapter argues", "Este capítulo sostiene"),
      })),
    });
    assert.equal(save.ok, true, `Unexpected rejections: ${JSON.stringify(save.rejected)}`);
    assert.equal((await gateStep(workDir, "translate")).ok, true);

    const assembled = await assembleRun(workDir);
    assert.equal(assembled.hasGaps, false);
    assert.equal((await gateStep(workDir, "assemble")).ok, true);
    assert.equal((await verifyRun(workDir)).ok, true);

    // Now break Pandoc/Typst markers in assembled output and verify `verifyRun` catches every one
    const outPath = path.join(workDir, "artifacts/book-chapter-pandoc-es.md");
    const goodText = await readFile(outPath, "utf8");
    const broken = goodText
      .replace("`#index[Ciclo de retroalimentación]`{=typst}", "Ciclo de retroalimentación")
      .replace("::: info", "info")
      .replace("{#ch-feedback-loops}", "")
      .replace('<span class="small">', "");
    await writeFile(outPath, broken, "utf8");

    const badVerify = await verifyRun(workDir);
    assert.equal(badVerify.ok, false);
    const mdCheck = badVerify.checks.find((c) => c.name === "markdown-preservation");
    assert.ok(mdCheck.findings.some((f) => f.kind === "pandoc-index-marker-mismatch"));
    assert.ok(mdCheck.findings.some((f) => f.kind === "pandoc-div-open-mismatch"));
    assert.ok(mdCheck.findings.some((f) => f.kind === "pandoc-id-mismatch"));
    assert.ok(mdCheck.findings.some((f) => f.kind === "html-span-mismatch"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("json-preservation catches placeholder drift, untranslated JSON, and corrupt experts.json cleanly", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-jsongate-"));
  try {
    const workDir = path.join(tmpDir, "work");
    const sampleJson = path.join(REPO_ROOT, "examples/sample-locales.json");

    await initRun({
      sourceFile: sampleJson,
      toLanguages: "es:Spanish",
      skipGlossary: true,
      workDir,
    });
    await submitArtifact(workDir, "analyze", {
      domain: "developer tools",
      main_themes: ["reliability", "localization"],
      key_concepts: ["dashboard", "reviews"],
      overall_summary: "Locale strings for a developer platform landing page and dashboard.",
    });
    await gateStep(workDir, "analyze");
    await submitArtifact(workDir, "experts", sampleExperts);
    await gateStep(workDir, "experts");
    await prepareRun(workDir);
    await gateStep(workDir, "prepare");

    // 1. Write untranslated copy of source JSON -> verifyRun catches untranslated-output
    const sourceText = await readFile(sampleJson, "utf8");
    await writeFile(path.join(workDir, "artifacts/sample-locales-es.json"), sourceText, "utf8");
    let ver = await verifyRun(workDir);
    assert.equal(ver.ok, false);
    let jsonCheck = ver.checks.find((c) => c.name === "json-preservation");
    assert.ok(jsonCheck.findings.some((f) => f.kind === "untranslated-output"));

    // 2. Write translated JSON with renamed placeholder {{nombreUsuario}} -> catches placeholder-mismatch
    const parsed = JSON.parse(sourceText);
    parsed.hero.headline = "Despliega software confiable sin agotar a tu equipo";
    parsed.hero.subheadline = "Bienvenido, {{nombreUsuario}} — tienes {cantidad} revisiones.";
    await writeFile(
      path.join(workDir, "artifacts/sample-locales-es.json"),
      JSON.stringify(parsed, null, 2),
      "utf8"
    );
    ver = await verifyRun(workDir);
    jsonCheck = ver.checks.find((c) => c.name === "json-preservation");
    assert.ok(jsonCheck.findings.some((f) => f.kind === "placeholder-mismatch"));

    // 3. Corrupt experts.json -> gate/verify must fail gracefully instead of throwing uncaught
    await writeFile(path.join(workDir, "artifacts/experts.json"), "{ not valid json", "utf8");
    ver = await verifyRun(workDir);
    assert.equal(ver.ok, false);
    assert.ok(ver.errors.some((e) => e.artifact === "experts.json"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("empty and whitespace-only Markdown files pass prepare and assemble gates cleanly", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-empty-md-"));
  try {
    for (const [name, content] of [
      ["empty.md", ""],
      ["spaces.md", "   \n\n  \n"],
    ]) {
      const srcPath = path.join(tmpDir, name);
      const workDir = path.join(tmpDir, `work-${name}`);
      await writeFile(srcPath, content, "utf8");
      await initRun({
        sourceFile: srcPath,
        toLanguages: "es:Spanish",
        skipGlossary: true,
        workDir,
      });
      await submitArtifact(workDir, "analyze", {
        title: "Empty",
        source_filename: name,
        main_themes: ["empty"],
        key_points: ["No prose content"],
        section_summaries: [],
        overall_summary: "An empty or whitespace-only placeholder markdown document for edge-case testing.",
      });
      assert.equal((await gateStep(workDir, "analyze")).ok, true);
      await submitArtifact(workDir, "experts", sampleExperts);
      assert.equal((await gateStep(workDir, "experts")).ok, true);
      await prepareRun(workDir);
      assert.equal((await gateStep(workDir, "prepare")).ok, true);
      assert.equal((await gateStep(workDir, "translate")).ok, true);
      const assembled = await assembleRun(workDir);
      assert.equal(assembled.hasGaps, false);
      assert.equal((await gateStep(workDir, "assemble")).ok, true);
      const out = await readFile(assembled.files[0].path, "utf8");
      assert.equal(out, content);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("experts prompt and gate require verifiable evidence (>=10 chars) per expert", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-experts-ev-"));
  try {
    const workDir = path.join(tmpDir, "work");
    await initRun({
      sourceFile: path.join(REPO_ROOT, "examples/sample-article.md"),
      toLanguages: "es:Spanish",
      skipGlossary: true,
      workDir,
    });
    await submitArtifact(workDir, "analyze", {
      title: "Domain Fluency",
      source_filename: "sample-article.md",
      main_themes: ["domain fluency"],
      key_points: ["Point 1"],
      section_summaries: [],
      overall_summary: "An article about building domain fluency and measuring engineering outcomes.",
    });
    await gateStep(workDir, "analyze");

    // Prompt must instruct model to supply evidence
    const expPrompts = await buildStepPrompts(workDir, "experts");
    assert.match(expPrompts.prompts[0].system, /evidence/i);
    assert.match(expPrompts.prompts[0].user, /"evidence"/);

    // Submitting experts without evidence must fail schema validation
    const missingEvidence = {
      es: {
        language: "Spanish",
        experts: [
          { name: "Ana Perez", known_for: "Author on software architecture", region: "Spain" },
          { name: "Luis Gomez", known_for: "Principal engineer in distributed systems", region: "Mexico", evidence: "too short" },
          { name: "Sofia Ruiz", known_for: "Professor of computer science", region: "Argentina", evidence: "Professor at UBA (dc.uba.ar)" },
        ],
      },
    };
    await assert.rejects(
      () => submitArtifact(workDir, "experts", missingEvidence),
      (err) => err.reason === "schema-validation-failed" && /evidence/.test(err.message)
    );

    // Even if written directly to disk, experts gate must reject missing/short evidence
    await writeFile(
      path.join(workDir, "artifacts/experts.json"),
      JSON.stringify(missingEvidence, null, 2),
      "utf8"
    );
    const gateRes = await gateStep(workDir, "experts");
    assert.equal(gateRes.ok, false);
    assert.ok(gateRes.errors[0].errors.some((e) => e.includes("experts[0].evidence")));
    assert.ok(gateRes.errors[0].errors.some((e) => e.includes("experts[1].evidence")));

    // Valid experts with concrete evidence pass submit + gate cleanly
    await submitArtifact(workDir, "experts", sampleExperts);
    assert.equal((await gateStep(workDir, "experts")).ok, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
