---
name: pi-translate
description: Translate Markdown/large content files or structured JSON files into one or more target languages using macro context analysis, real regional domain experts, optional canonical glossaries, 3-stage per-segment terminology localization with ±1 sliding context, smart JSON chunking, SQLite resume, and deterministic preservation gates. Use when the user asks to translate a JSON file, locale file, documentation, book chapter, or large content file.
argument-hint: "<source-file> --to <es:Spanish,fr:French> [--voice '...'] [--out-dir <dir>] [--format-preset standard|pandoc-typst|plain] [--runner subagents|api]"
license: MIT
---

# pi-translate — Context-Aware Translation Orchestrator

Drive a high-craft, meaning-preserving translation of a Markdown/prose document or structured JSON file from start to verified output.

**Core principle:** Code owns state (`status.json`, SQLite job queue `translation.db`, splitting, reassembly, and preservation gates). You and your subagent workers own translation craft (macro analysis, real regional experts, terminology localization, and natural meaning-preserving translation).

## Resolving the CLI

Resolve `CLI` once at the start of the run:
- If `pi-translate` is on `PATH`, use `pi-translate`.
- Otherwise invoke the bundled entrypoint directly relative to this skill file:
  `node <path-to-this-skill-dir>/../../bin/pi-translate.mjs`

Never edit `status.json` or `translation.db` by hand — only CLI commands (`init`, `prepare`, `submit`, `batch save`, `assemble`, `gate`) mutate run state.

## Step 0 — Start or Resume a Run

Determine from the user's request:
- `source-file` (Markdown, plain text, or JSON)
- `to` target languages (`es:Spanish,fr:French` — standard ISO codes like `es,fr,ja` also auto-expand)
- Optional: `--from <source language>` (default `English`), `--voice "<author tone>"`, `--format-preset standard|pandoc-typst|plain` or `--format-guide <path>`, `--glossary <existing.json>` or `--skip-glossary`, `--out-dir <dir>`, `--work-dir <dir>` (default `.pi-translate/<slug>`).

Check whether `<work-dir>/status.json` already exists:
- **If it exists:** Resume! Never call `init` on an existing run. Inspect with:
  ```bash
  $CLI status --work-dir <work-dir> --json
  ```
- **If it does not exist:** Initialize:
  ```bash
  $CLI init <source-file> --to "<langs>" --work-dir <work-dir> [--out-dir <dir>] [--voice "..."] [--format-preset standard] [--glossary <path> | --skip-glossary] --json
  ```

## Orchestration Loop

Repeat until `next` reports `complete: true`:

```bash
$CLI next --work-dir <work-dir> --json
```

- If `complete: true` → jump to **Completion**.
- If `ok: false` (`reason: "task-failed"`) → **Stop immediately.** Report the failed step and gate diagnostics to the user. Never bypass or hand-edit `status.json`.
- Otherwise execute the returned `step`, then gate it with:
  ```bash
  $CLI gate --work-dir <work-dir> --step <step> --json
  ```
  - Exit 0 marks the step `done`.
  - Non-zero returns exact `errors`, `missingArtifacts`, and `checks`. Fix the named issue and re-gate (locked after 3 consecutive failures; recovery requires explicit `--force` after fixing).

---

### Step 1: `analyze` (LLM)

Build macro understanding of the entire file before translating a single line.

1. Fetch the exact prompt:
   ```bash
   $CLI prompt --work-dir <work-dir> --step analyze --json
   ```
2. Run the prompt (via a fresh subagent or directly in your session), producing valid JSON (`summary.json` for Markdown, `analysis.json` for JSON).
3. Submit and gate:
   ```bash
   $CLI submit --work-dir <work-dir> --step analyze --file <tmp-analysis.json> --json
   $CLI gate --work-dir <work-dir> --step analyze --json
   ```

### Step 2: `experts` (LLM)

Identify **3 real, verifiable native-speaking thought leaders** per target language whose domain expertise informs cultural framing and natural terminology.

1. Fetch per-language prompts:
   ```bash
   $CLI prompt --work-dir <work-dir> --step experts --json
   ```
2. Run each language prompt (sequentially or in parallel subagents — one per target language). Verify every expert is a real person (never fictional personas) with a substantive `known_for` (≥10 chars) and `region`.
3. Combine into one JSON object keyed by `language_code` (`{ "es": { "language": "Spanish", "experts": [...] }, ... }`), then submit and gate:
   ```bash
   $CLI submit --work-dir <work-dir> --step experts --file <tmp-experts.json> --json
   $CLI gate --work-dir <work-dir> --step experts --json
   ```

### Step 3: `glossary` (LLM — optional)

Skipped automatically if `--skip-glossary` was passed, or already `done` if `--glossary <path>` was imported.

1. Fetch the glossary prompt:
   ```bash
   $CLI prompt --work-dir <work-dir> --step glossary --json
   ```
2. Produce canonical source→target mappings for recurring domain terms, product names, and coined phrases across all target languages.
3. Submit and gate:
   ```bash
   $CLI submit --work-dir <work-dir> --step glossary --file <tmp-glossary.json> --json
   $CLI gate --work-dir <work-dir> --step glossary --json
   ```
   *(Tip: for multi-chapter books or multi-file repos, pass `<work-dir>/artifacts/glossary.json` to subsequent runs via `--glossary` so terminology stays 100% consistent across files.)*

### Step 4: `prepare` (Deterministic)

Split the document into typed segments with ±1 sliding context (Markdown) or smart-chunked JSON units, enqueue in SQLite (`translation.db`), and auto-complete non-translatable passthrough units (code blocks, images, YAML frontmatter, directives, numbers, booleans, nulls).

```bash
$CLI prepare --work-dir <work-dir> --json
$CLI gate --work-dir <work-dir> --step prepare --json
```

### Step 5: `translate` (Pi Subagents by default, or optional High-Concurrency API Runner)

Choose execution strategy:

#### Mode A — Pi Subagent Workers (Default — zero extra API keys needed)

1. If resuming an interrupted session, reclaim any stale `processing` jobs on the first claim with `--reset-stale`.
2. Claim batches of pending jobs:
   ```bash
   $CLI batch claim --work-dir <work-dir> --size 6 --json > <work-dir>/logs/batch-1.json
   ```
   - Repeat claiming disjoint batches (e.g. 2–4 batches in parallel if there are many pending jobs; each claim atomically marks those jobs `processing`).
   - Stop claiming when `jobs.length === 0`.
3. Dispatch one focused Pi subagent per claimed batch (using `pi-translate-worker` or `worker`/`delegate` if `pi-subagents` is available, or running sequentially inline if subagents are unavailable). Give each worker ONLY:
   - The path to its claimed batch JSON file (`<work-dir>/logs/batch-<N>.json`)
   - The path to the worker reference guide:
     - Markdown/content mode: `references/worker-content.md` (relative to this skill)
     - JSON mode: `references/worker-json.md` (relative to this skill)
   - The output path to write its results JSON (`<work-dir>/logs/batch-<N>-results.json`)
4. As each worker finishes, save its validated results into SQLite:
   ```bash
   $CLI batch save --work-dir <work-dir> --file <work-dir>/logs/batch-<N>-results.json --json
   ```
   - `batch save` immediately validates JSON key/type/array-length preservation and non-empty strings. If any items are in `rejected[]`, repair only those rejected items and re-save.
5. Repeat claim → translate → save until `pending == 0` and `processing == 0` in `$CLI status --work-dir <work-dir> --json`, then gate:
   ```bash
   $CLI gate --work-dir <work-dir> --step translate --json
   ```

#### Mode B — Optional Direct OpenAI-Compatible API Runner (for huge files)

When the user explicitly asks for high-concurrency API execution (or provides `--runner api` / API env vars like `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `DASHSCOPE_API_KEY`, `OPENAI_API_KEY`, or `PI_TRANSLATE_API_BASE` + `PI_TRANSLATE_MODEL`):

```bash
$CLI run --work-dir <work-dir> --jobs-only --concurrency 15 --json
$CLI gate --work-dir <work-dir> --step translate --json
```

### Step 6: `assemble` (Deterministic + Mechanical Preservation Gates)

Reconstruct every target-language output in exact original order and run all mechanical checks (`db-completeness`, `experts-contract`, and `json-preservation` or `markdown-preservation`):

```bash
$CLI assemble --work-dir <work-dir> --json
$CLI gate --work-dir <work-dir> --step assemble --json
```

## Completion

Verify `$CLI status --work-dir <work-dir> --json` shows every step `done` (or `skipped` for optional `glossary`) and `complete == total` in SQLite. Report:
- Output file paths (in `<work-dir>/artifacts/` and `--out-dir` if specified)
- Target languages, total units translated vs. passthrough
- Where `experts.json` and `glossary.json` live (so the user can inspect or reuse the glossary on additional files)
