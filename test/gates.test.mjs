import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  gateStep,
  getNextStep,
  initRun,
  prepareRun,
  submitArtifact,
} from "../src/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

test("markdown-preservation gate catches dropped code blocks and untranslated files", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-mdgate-"));
  try {
    const workDir = path.join(tmpDir, "work");
    const sample = path.join(REPO_ROOT, "examples/sample-article.md");
    await initRun({
      sourceFile: sample,
      toLanguages: "es:Spanish",
      skipGlossary: true,
      workDir,
    });

    await submitArtifact(workDir, "analyze", {
      title: "Domain Fluency",
      source_filename: "sample-article.md",
      main_themes: ["domain fluency"],
      key_points: ["Point 1"],
      section_summaries: [{ section: "Intro", summary: "Introduces domain fluency." }],
      overall_summary: "A short article about building domain fluency and measuring engineering outcomes.",
    });
    await gateStep(workDir, "analyze");

    await submitArtifact(workDir, "experts", {
      es: {
        language: "Spanish",
        experts: [
          { name: "Ana Perez", known_for: "Author on software architecture", region: "Spain" },
          { name: "Luis Gomez", known_for: "Principal engineer in distributed systems", region: "Mexico" },
          { name: "Sofia Ruiz", known_for: "Professor of computer science", region: "Argentina" },
        ],
      },
    });
    await gateStep(workDir, "experts");
    await prepareRun(workDir);
    await gateStep(workDir, "prepare");

    // Write a corrupt output missing the code block & footnote
    await writeFile(
      path.join(workDir, "artifacts/sample-article-es.md"),
      "# Fluidez de dominio\n\nSolo un parrafo sin codigo ni enlace.\n"
    );

    const res = await gateStep(workDir, "assemble");
    assert.equal(res.ok, false);
    const mdCheck = res.checks.find((c) => c.name === "markdown-preservation");
    assert.equal(mdCheck.ok, false);
    assert.ok(mdCheck.findings.some((f) => f.kind === "code-block-modified"));
    assert.ok(mdCheck.findings.some((f) => f.kind === "missing-footnote-ref"));
    assert.ok(mdCheck.findings.some((f) => f.kind === "missing-link-url"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
