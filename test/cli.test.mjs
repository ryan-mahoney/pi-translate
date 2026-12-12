import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "bin/pi-translate.mjs");

const runBin = async (args) => {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args]);
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout || "", stderr: err.stderr || "" };
  }
};

test("CLI help, presets, init, duplicate-init refusal, status, and next JSON contract", async () => {
  const help = await runBin(["--help"]);
  assert.equal(help.code, 0);
  assert.ok(help.stdout.includes("pi-translate"));

  const presets = await runBin(["presets", "--json"]);
  assert.equal(presets.code, 0);
  assert.deepEqual(JSON.parse(presets.stdout).presets, ["standard", "pandoc-typst", "plain"]);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-cli-"));
  try {
    const workDir = path.join(tmpDir, "run1");
    const init = await runBin([
      "init",
      path.join(REPO_ROOT, "examples/sample-locales.json"),
      "--to",
      "es,ja",
      "--skip-glossary",
      "--work-dir",
      workDir,
      "--json",
    ]);
    assert.equal(init.code, 0);
    const initBody = JSON.parse(init.stdout);
    assert.equal(initBody.ok, true);
    assert.equal(initBody.mode, "json");
    assert.deepEqual(
      initBody.languages.map((l) => l.language_name),
      ["Spanish", "Japanese"]
    );

    // Duplicate init must refuse with non-zero exit code
    const dup = await runBin([
      "init",
      path.join(REPO_ROOT, "examples/sample-locales.json"),
      "--to",
      "es",
      "--work-dir",
      workDir,
      "--json",
    ]);
    assert.equal(dup.code, 1);
    assert.equal(JSON.parse(dup.stdout).reason, "workdir-exists");

    const next = await runBin(["next", "--work-dir", workDir, "--json"]);
    assert.equal(next.code, 0);
    assert.equal(JSON.parse(next.stdout).step, "analyze");

    const status = await runBin(["status", "--work-dir", workDir, "--json"]);
    assert.equal(status.code, 0);
    assert.equal(JSON.parse(status.stdout).status.tasks.glossary.state, "skipped");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
