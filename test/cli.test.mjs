import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "bin/pi-translate.mjs");

const runBin = async (args, binPath = CLI_PATH) => {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [binPath, ...args]);
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout || "", stderr: err.stderr || "" };
  }
};

test("CLI help, version, presets, symlink invocation, and zero SQLite ExperimentalWarning on stderr", async () => {
  const help = await runBin(["--help"]);
  assert.equal(help.code, 0);
  assert.ok(help.stdout.includes("pi-translate"));
  assert.ok(help.stdout.includes("verify"));
  assert.ok(help.stdout.includes("reset"));
  assert.ok(help.stdout.includes("--max-retries"));
  assert.equal(help.stderr.includes("ExperimentalWarning"), false);

  const ver = await runBin(["--version", "--json"]);
  assert.equal(ver.code, 0);
  assert.ok(typeof JSON.parse(ver.stdout).version === "string");
  assert.equal(ver.stderr.includes("ExperimentalWarning"), false);

  const presets = await runBin(["presets", "--json"]);
  assert.equal(presets.code, 0);
  assert.deepEqual(JSON.parse(presets.stdout).presets, ["standard", "pandoc-typst", "plain"]);
  assert.equal(presets.stderr.includes("ExperimentalWarning"), false);

  // Symlink invocation regression test (matches `npx pi-translate` / `node_modules/.bin/pi-translate`)
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-sym-"));
  try {
    const linkPath = path.join(tmpDir, "pi-translate");
    await symlink(CLI_PATH, linkPath);
    const viaLink = await runBin(["presets", "--json"], linkPath);
    assert.equal(viaLink.code, 0);
    assert.deepEqual(JSON.parse(viaLink.stdout).presets, ["standard", "pandoc-typst", "plain"]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("CLI init, --flag=value, duplicate-init refusal, status, next, prepare, reset, verify, and usage error JSON contract", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pi-translate-cli-"));
  try {
    const workDir = path.join(tmpDir, "run1");
    const init = await runBin([
      "init",
      path.join(REPO_ROOT, "examples/sample-locales.json"),
      "--to=es,ja",
      "--skip-glossary",
      `--work-dir=${workDir}`,
      "--json",
    ]);
    assert.equal(init.code, 0);
    assert.equal(init.stderr.includes("ExperimentalWarning"), false);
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

    // Prepare touches SQLite -> stderr must STILL have zero ExperimentalWarning!
    const prep = await runBin(["prepare", "--work-dir", workDir, "--json"]);
    assert.equal(prep.code, 0);
    assert.equal(prep.stderr.includes("ExperimentalWarning"), false);
    assert.equal(JSON.parse(prep.stdout).ok, true);

    // Verify before translation -> returns exit 1 with structured JSON
    const ver = await runBin(["verify", "--work-dir", workDir, "--json"]);
    assert.equal(ver.code, 1);
    assert.equal(ver.stderr.includes("ExperimentalWarning"), false);
    assert.equal(JSON.parse(ver.stdout).ok, false);

    // Reset with --stale --step analyze -> exit 0
    const rst = await runBin(["reset", "--work-dir", workDir, "--stale", "--step", "analyze", "--json"]);
    assert.equal(rst.code, 0);
    assert.equal(JSON.parse(rst.stdout).resetStep, "analyze");

    // Usage errors return exit 2 and valid JSON when --json is set
    const badReset = await runBin(["reset", "--work-dir", workDir, "--json"]);
    assert.equal(badReset.code, 2);
    assert.equal(JSON.parse(badReset.stdout).reason, "usage-error");

    const badSize = await runBin(["batch", "claim", "--work-dir", workDir, "--size", "0", "--json"]);
    assert.equal(badSize.code, 2);
    assert.equal(JSON.parse(badSize.stdout).reason, "usage-error");

    const flagAsVal = await runBin(["status", "--work-dir", "--json"]);
    assert.equal(flagAsVal.code, 2);
    assert.equal(JSON.parse(flagAsVal.stdout).reason, "usage-error");

    const bothInputs = await runBin([
      "submit",
      "--work-dir",
      workDir,
      "--step",
      "analyze",
      "--file",
      "a.json",
      "--stdin",
      "--json",
    ]);
    assert.equal(bothInputs.code, 2);
    assert.equal(JSON.parse(bothInputs.stdout).reason, "usage-error");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
