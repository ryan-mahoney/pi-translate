#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_MAX_CHUNK_BYTES,
  DEFAULT_MAX_RETRIES,
  EXIT_FAIL,
  EXIT_PASS,
  EXIT_USAGE,
} from "../src/constants.mjs";
import { BUILTIN_PRESET_NAMES } from "../src/presets.mjs";
import {
  assembleRun,
  buildStepPrompts,
  claimBatch,
  getNextStep,
  getStatus,
  initRun,
  prepareRun,
  saveBatchResults,
  submitArtifact,
} from "../src/runner.mjs";
import { gateStep } from "../src/gates.mjs";
import { runApiPipeline, runApiTranslateJobs } from "../src/api-runner.mjs";

const usage = () => `pi-translate — Context-aware LLM translation for Markdown/content and JSON

Usage:
  pi-translate init <source-file> --to <langs> [options]
  pi-translate status --work-dir <dir> [--json]
  pi-translate next --work-dir <dir> [--json]
  pi-translate prepare --work-dir <dir> [--json]
  pi-translate prompt --work-dir <dir> --step <analyze|experts|glossary> [--json]
  pi-translate submit --work-dir <dir> --step <analyze|experts|glossary> (--file <path> | --stdin) [--json]
  pi-translate batch claim --work-dir <dir> [--size <N>] [--reset-stale] [--json]
  pi-translate batch save --work-dir <dir> (--file <path> | --stdin) [--json]
  pi-translate run --work-dir <dir> [--jobs-only] [--concurrency <N>] [--model <m>] [--fast-model <m>] [--api-base <url>] [--api-key <key>] [--json]
  pi-translate assemble --work-dir <dir> [--json]
  pi-translate gate --work-dir <dir> --step <step> [--force] [--json]
  pi-translate presets

Init options:
  --to <langs>               Comma-separated target languages, e.g. "es:Spanish,fr:French" or "es,ja"
  --from <language>          Source language name (default: English)
  --mode <auto|markdown|json> Pipeline mode (default: auto by file extension)
  --voice <text>             Author voice / tone guidance
  --format-preset <name>     Formatting preset: ${BUILTIN_PRESET_NAMES.join(", ")} (default: standard)
  --format-guide <path>      Custom formatting guide Markdown file (overrides preset)
  --glossary <path>          Import an existing glossary.json (marks glossary step done)
  --skip-glossary            Skip the optional glossary generation step
  --max-chunk-bytes <N>      Smart JSON subdivision threshold in bytes; 0 = top-level keys only (default: ${DEFAULT_MAX_CHUNK_BYTES})
  --work-dir <dir>           Run workdir (default: .pi-translate/<slug>)
  --out-dir <dir>            Copy assembled translated files to this directory as well

Global options:
  --json                     Emit machine-readable JSON on stdout
  --help, -h                 Show this help`;

const VALUE_FLAGS = new Set([
  "--to",
  "--from",
  "--mode",
  "--voice",
  "--format-preset",
  "--format-guide",
  "--glossary",
  "--max-chunk-bytes",
  "--work-dir",
  "--out-dir",
  "--step",
  "--file",
  "--size",
  "--concurrency",
  "--max-retries",
  "--api-base",
  "--api-key",
  "--model",
  "--fast-model",
]);

const BOOL_FLAGS = new Set([
  "--json",
  "--help",
  "-h",
  "--skip-glossary",
  "--stdin",
  "--reset-stale",
  "--force",
  "--jobs-only",
]);

export const parseCliArgs = (argv) => {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (BOOL_FLAGS.has(token)) {
      flags[token] = true;
      continue;
    }
    if (VALUE_FLAGS.has(token)) {
      const value = argv[i + 1];
      if (typeof value !== "string") {
        throw new Error(`Missing value for ${token}`);
      }
      flags[token] = value;
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      throw new Error(`Unknown option '${token}'`);
    }
    positionals.push(token);
  }

  return { positionals, flags };
};

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
};

const readInputPayload = async (flags) => {
  if (flags["--file"]) {
    return readFile(path.resolve(process.cwd(), flags["--file"]), "utf8");
  }
  if (flags["--stdin"]) {
    return readStdin();
  }
  throw new Error("Expected --file <path> or --stdin");
};

const emit = (jsonMode, body, humanText, { stderr = false } = {}) => {
  const out = jsonMode ? `${JSON.stringify(body, null, 2)}\n` : `${humanText}\n`;
  if (stderr && !jsonMode) process.stderr.write(out);
  else process.stdout.write(out);
};

const requireWorkDir = (flags) => {
  if (!flags["--work-dir"]) {
    throw new Error("Missing required option --work-dir <dir>");
  }
  return flags["--work-dir"];
};

export const runCli = async (argv) => {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n\n${usage()}\n`);
    return EXIT_USAGE;
  }

  const { positionals, flags } = parsed;
  const jsonMode = Boolean(flags["--json"]);

  if (flags["--help"] || flags["-h"] || positionals.length === 0) {
    process.stdout.write(`${usage()}\n`);
    return EXIT_PASS;
  }

  const cmd = positionals[0];

  try {
    if (cmd === "presets") {
      const body = { presets: BUILTIN_PRESET_NAMES };
      emit(jsonMode, body, `Available formatting presets: ${BUILTIN_PRESET_NAMES.join(", ")}`);
      return EXIT_PASS;
    }

    if (cmd === "init") {
      const sourceFile = positionals[1];
      if (!sourceFile) {
        process.stderr.write(`init requires <source-file>\n\n${usage()}\n`);
        return EXIT_USAGE;
      }
      if (!flags["--to"]) {
        process.stderr.write(`init requires --to <langs>\n\n${usage()}\n`);
        return EXIT_USAGE;
      }
      const res = await initRun({
        sourceFile,
        toLanguages: flags["--to"],
        fromLanguage: flags["--from"] || "English",
        mode: flags["--mode"] || "auto",
        voice: flags["--voice"] || null,
        formatPreset: flags["--format-preset"] || "standard",
        formatGuidePath: flags["--format-guide"] || null,
        glossaryPath: flags["--glossary"] || null,
        skipGlossary: Boolean(flags["--skip-glossary"]),
        maxChunkBytes:
          flags["--max-chunk-bytes"] !== undefined
            ? Number(flags["--max-chunk-bytes"])
            : DEFAULT_MAX_CHUNK_BYTES,
        workDir: flags["--work-dir"] || null,
        outDir: flags["--out-dir"] || null,
      });
      emit(
        jsonMode,
        { ok: true, workDir: res.workDir, mode: res.config.mode, slug: res.config.slug, languages: res.config.to_languages },
        `initialized workDir=${res.workDir} mode=${res.config.mode} languages=${res.config.to_languages.map((l) => l.language_code).join(",")}`
      );
      return EXIT_PASS;
    }

    if (cmd === "status") {
      const workDir = requireWorkDir(flags);
      const res = await getStatus(workDir);
      const lines = [
        `workDir=${res.workDir} mode=${res.config.mode} source=${res.config.source_filename} languages=${res.config.to_languages.map((l) => l.language_code).join(",")}`,
      ];
      for (const [step, entry] of Object.entries(res.status.tasks)) {
        lines.push(
          `  step=${step} state=${entry.state} attempts=${entry.attempts} consecutiveFailures=${entry.consecutiveFailures}`
        );
      }
      if (res.db?.initialized) {
        lines.push(
          `  jobs: complete=${res.db.complete}/${res.db.total} pending=${res.db.pending} processing=${res.db.processing} failed=${res.db.failed} passthrough=${res.db.passthrough}`
        );
      }
      emit(jsonMode, res, lines.join("\n"));
      return EXIT_PASS;
    }

    if (cmd === "next") {
      const workDir = requireWorkDir(flags);
      const res = await getNextStep(workDir);
      if (!res.ok) {
        emit(
          jsonMode,
          res,
          `ok=false reason=${res.reason} failedTasks=${(res.failedTasks || []).join(",")}`,
          { stderr: true }
        );
        return EXIT_FAIL;
      }
      if (res.complete) {
        emit(
          jsonMode,
          res,
          `ok=true complete=true mode=${res.mode} outputs=${res.outputs.join(",")}`
        );
        return EXIT_PASS;
      }
      emit(
        jsonMode,
        res,
        `step=${res.step} kind=${res.kind} mode=${res.mode} inputs=${res.requiredInputs.join(",")}`
      );
      return EXIT_PASS;
    }

    if (cmd === "prepare") {
      const workDir = requireWorkDir(flags);
      const res = await prepareRun(workDir);
      emit(
        jsonMode,
        { ok: true, ...res },
        `prepared mode=${res.mode} total=${res.totalJobs} translatable=${res.translatableJobs} passthrough=${res.passthroughJobs}`
      );
      return EXIT_PASS;
    }

    if (cmd === "prompt") {
      const workDir = requireWorkDir(flags);
      const step = flags["--step"];
      if (!step) throw new Error("prompt requires --step <analyze|experts|glossary>");
      const res = await buildStepPrompts(workDir, step);
      const human = res.prompts
        .map(
          (p) =>
            `=== PROMPT [${p.id}] ===\n[SYSTEM]\n${p.system}\n\n[USER]\n${p.user}\n`
        )
        .join("\n");
      emit(jsonMode, res, human);
      return EXIT_PASS;
    }

    if (cmd === "submit") {
      const workDir = requireWorkDir(flags);
      const step = flags["--step"];
      if (!step) throw new Error("submit requires --step <analyze|experts|glossary>");
      const raw = await readInputPayload(flags);
      const res = await submitArtifact(workDir, step, raw);
      emit(jsonMode, { ok: true, ...res }, `submitted step=${step} artifact=${res.artifact} path=${res.path}`);
      return EXIT_PASS;
    }

    if (cmd === "batch") {
      const sub = positionals[1];
      const workDir = requireWorkDir(flags);
      if (sub === "claim") {
        const size = flags["--size"] ? Number(flags["--size"]) : 5;
        const res = await claimBatch(workDir, {
          size,
          resetStale: Boolean(flags["--reset-stale"]),
        });
        emit(
          jsonMode,
          res,
          `claimed=${res.jobs.length} mode=${res.mode} complete=${res.remainingStats.complete}/${res.remainingStats.total} pending=${res.remainingStats.pending}`
        );
        return EXIT_PASS;
      }
      if (sub === "save") {
        const raw = await readInputPayload(flags);
        const res = await saveBatchResults(workDir, raw);
        emit(
          jsonMode,
          res,
          `saved=${res.savedCount} rejected=${res.rejectedCount} complete=${res.stats.complete}/${res.stats.total}`,
          { stderr: !res.ok }
        );
        return res.ok ? EXIT_PASS : EXIT_FAIL;
      }
      process.stderr.write(`Unknown batch subcommand '${sub || ""}'; expected 'claim' or 'save'\n`);
      return EXIT_USAGE;
    }

    if (cmd === "run") {
      const workDir = requireWorkDir(flags);
      const apiConfig = {
        apiBase: flags["--api-base"],
        apiKey: flags["--api-key"],
        model: flags["--model"],
        fastModel: flags["--fast-model"],
      };
      const concurrency = flags["--concurrency"] ? Number(flags["--concurrency"]) : null;
      const maxRetries = flags["--max-retries"] ? Number(flags["--max-retries"]) : DEFAULT_MAX_RETRIES;

      const onStep = jsonMode
        ? null
        : ({ step, phase, ok }) => {
            if (phase === "start") process.stderr.write(`[pi-translate] starting ${step}...\n`);
            else process.stderr.write(`[pi-translate] ${step}: ${ok ? "ok" : "FAILED"}\n`);
          };
      const onProgress = jsonMode
        ? null
        : ({ completed, failed, total }) => {
            process.stderr.write(
              `[pi-translate] translate progress: ${completed}/${total} complete (${failed} failed)\n`
            );
          };

      if (flags["--jobs-only"]) {
        const res = await runApiTranslateJobs(workDir, {
          apiConfig,
          concurrency,
          maxRetries,
          onProgress,
        });
        const ok = res.failed === 0;
        emit(
          jsonMode,
          { ok, ...res },
          `translated completed=${res.completed}/${res.total} failed=${res.failed}`,
          { stderr: !ok }
        );
        return ok ? EXIT_PASS : EXIT_FAIL;
      }

      const res = await runApiPipeline(workDir, {
        apiConfig,
        concurrency,
        maxRetries,
        onStep,
        onProgress,
      });
      emit(
        jsonMode,
        res,
        res.ok
          ? `completed mode=${res.mode} workDir=${res.workDir}`
          : `failed step=${res.failedStep}`,
        { stderr: !res.ok }
      );
      return res.ok ? EXIT_PASS : EXIT_FAIL;
    }

    if (cmd === "assemble") {
      const workDir = requireWorkDir(flags);
      const res = await assembleRun(workDir);
      emit(
        jsonMode,
        { ok: !res.hasGaps, ...res },
        `assembled mode=${res.mode} files=${res.files.map((f) => f.filename).join(",")} gaps=${res.gaps.length}`,
        { stderr: res.hasGaps }
      );
      return res.hasGaps ? EXIT_FAIL : EXIT_PASS;
    }

    if (cmd === "gate") {
      const workDir = requireWorkDir(flags);
      const step = flags["--step"];
      if (!step) throw new Error("gate requires --step <step>");
      const res = await gateStep(workDir, step, { force: Boolean(flags["--force"]) });
      emit(
        jsonMode,
        res,
        `step=${res.step} ok=${res.ok} state=${res.state}${res.reason ? ` reason=${res.reason}` : ""}`,
        { stderr: !res.ok }
      );
      return res.ok ? EXIT_PASS : EXIT_FAIL;
    }

    process.stderr.write(`Unknown command '${cmd}'\n\n${usage()}\n`);
    return EXIT_USAGE;
  } catch (err) {
    const reason = err.reason || "error";
    emit(jsonMode, { ok: false, reason, message: err.message }, `${reason}: ${err.message}`, {
      stderr: true,
    });
    return EXIT_FAIL;
  }
};

const isMain = () => {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
};

if (isMain()) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
