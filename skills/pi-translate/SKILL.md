---
name: pi-translate
description: Translate Markdown, prose, documentation, book chapters, or structured JSON (locale/i18n files, content datasets) into one or more languages with a resumable, gated pipeline - whole-document analysis, 3 real regional domain experts per language, an optional reusable glossary, per-segment term localization with neighbouring context, smart JSON chunking, and deterministic preservation checks. Use when the user asks to translate or localize a file, a locale file, docs, or a book, or to resume a pi-translate run.
license: MIT
compatibility: Requires Node.js >= 22.5 (built-in node:sqlite). pi-subagents is optional; API mode needs an OpenAI-compatible endpoint.
---

# pi-translate — context-aware translation orchestrator

You drive one translation run from source file to verified output. **The CLI owns state** (`config.json`, `status.json`, the SQLite queue `translation.db`, splitting, reassembly, gates). **You and your workers own craft** (analysis, experts, terminology, translation).

Never edit `status.json`, `config.json`, or `translation.db` by hand, and never hand-write the final translated files. Only CLI commands mutate a run.

Typical requests: `/skill:pi-translate docs/guide.md --to es,ja --voice "friendly, precise" --out-dir docs/i18n`, or "translate `locales/en.json` into German and Brazilian Portuguese". Every option below is a CLI `init` flag except `--runner subagents|api`, which only selects the translate mode in section 4 and must not be passed to the CLI.

## 1. Resolve the CLI

The CLI ships in the same package as this skill, two directories above this file's folder. Resolve once, then use the full command in every shell call (shell variables do not persist between tool calls):

1. **Bundled (preferred, always version-matched):** `node <dir-of-this-SKILL.md>/../../bin/pi-translate.mjs` — use the absolute path Pi gave you for this skill. Works for `pi install npm:…`, `pi install git:…`, and `pi install <local-path>`.
2. Otherwise, if `command -v pi-translate` succeeds, use `pi-translate`.
3. Otherwise, inside a project that has it as a dev dependency: `npx --no-install pi-translate`.

Check with `<CLI> presets --json` (expect `{"presets":["standard","pandoc-typst","plain"]}`). If Node is older than 22.5, stop and tell the user. Below, `CLI` means the resolved command.

Always pass `--json` and parse stdout. stdout is clean JSON; ignore anything on stderr such as Node's SQLite `ExperimentalWarning`. Exit codes: `0` ok, `1` failed (body has `ok:false` with `reason`/`errors`), `2` usage error.

## 2. Start or resume

From the request, collect:

| Input | Flag | Default |
|---|---|---|
| Source file (`.json` → JSON mode, anything else → Markdown/prose) | positional | — |
| Targets: `es:Spanish,fr:French`, or bare ISO codes `es,ja,pt-br,zh-tw` | `--to` | required |
| Source language name | `--from` | `English` |
| Author voice / tone | `--voice` | none |
| Formatting rules (Markdown only) | `--format-preset standard\|pandoc-typst\|plain` or `--format-guide <file.md>` | `standard` |
| Glossary | `--glossary <existing glossary.json>` (imports, marks step done) or `--skip-glossary` | generate one |
| JSON chunk size in bytes (`0` = top-level keys only) | `--max-chunk-bytes` | `8000` |
| Where to copy final files | `--out-dir` | none (outputs stay in `<work-dir>/artifacts/`) |
| Run directory | `--work-dir` | `.pi-translate/<source-file-slug>` |

Pick `--format-preset pandoc-typst` when the source contains `` `{=typst}` ``, `::: ` fenced divs, or `{#fig-…}` attributes; `plain` for transcripts or plain text. Pass an explicit `--work-dir` when two sources share a basename (e.g. several `en.json` files).

Then:

- If `<work-dir>/status.json` exists → **resume**: run `CLI status --work-dir <work-dir> --json` and go to the loop. Never run `init` on an existing run (it refuses with `reason: "workdir-exists"`).
- Otherwise → `CLI init <source-file> --to "<langs>" --work-dir <work-dir> [options] --json`.

Outputs are named `<stem>-<code><ext>` (e.g. `guide-es.md`, `en-fr.json`). If the user wants another name (such as `locales/fr.json`), copy the verified output after completion.

## 3. The loop

Repeat until `complete: true`:

```bash
CLI next --work-dir <work-dir> --json
```

- `complete: true` → go to **Completion**.
- `ok: false, reason: "task-failed"` → **stop**. Report `failedTasks` and the last gate diagnostics to the user. A step locks after 3 consecutive gate failures. Only after the cause is fixed, and only if the user agrees, unlock it with `CLI reset --work-dir <work-dir> --step <step> --json` (or re-gate with `--force`).
- Otherwise run the returned `step` as described below, then gate it:

```bash
CLI gate --work-dir <work-dir> --step <step> --json
```

Exit `0` marks the step `done`. Non-zero returns `errors`, `missingArtifacts`, and `checks[].findings`; fix exactly what they name and gate again.

## 4. Steps

### `analyze`, `experts`, `glossary` — macro LLM steps

All three follow the same pattern:

```bash
CLI prompt --work-dir <work-dir> --step <step> --json > <work-dir>/logs/prompt-<step>.json
# produce the artifact JSON (see below) and save it to <work-dir>/logs/<step>.json
CLI submit --work-dir <work-dir> --step <step> --file <work-dir>/logs/<step>.json --json
CLI gate   --work-dir <work-dir> --step <step> --json
```

The prompt file has `prompts[]`, each with `system` and `user` text (and `language_code` for experts). Follow the system and user text exactly and output only the JSON they ask for. You may do this yourself, or for a large source hand a fresh subagent the prompt file path and the output path so the full document stays out of your context. `submit` validates the schema and tells you precisely what is wrong.

- **`analyze`** → `summary.json` (Markdown: `title`, `source_filename`, `main_themes[1-10]`, `key_points[]`, `section_summaries[{section, summary}]`, `overall_summary` ≥ 40 chars) or `analysis.json` (JSON: `domain`, `main_themes[2-8]`, `key_concepts[]`, `overall_summary` ≥ 40 chars). Read the whole source before writing it.
- **`experts`** → one prompt per language. Combine the answers into a single object keyed by language code: `{ "es": { "language": "Spanish", "experts": [ {name, known_for, region, evidence}, ×3 ] }, … }`. Each expert must be a **real, verifiable** native-speaking practitioner, author, or academic in the document's domain from that language's region. Never invent people. `known_for` must be concrete (≥ 10 chars), and `evidence` must be one public anchor someone could check: a named book, an organization and role, a project, or a URL. When a web search tool is available, search every expert before submitting and replace anyone whose name and anchor you cannot confirm. Prefer distinctive, well-documented people over common names with generic bios.
- **`glossary`** (skipped automatically with `--skip-glossary`; already done with `--glossary`) → `{ "terms": [ { "source_term", "translations": { "<code>": "…" } , "notes"? } ] }` covering recurring domain terms, product names, and coined phrases, with a translation for **every** target code. Keep product and brand names untranslated unless they have an established localized form.

### `prepare` — deterministic

```bash
CLI prepare --work-dir <work-dir> --json
CLI gate --work-dir <work-dir> --step prepare --json
```

Splits the source into jobs in `translation.db`. Frontmatter, fenced code, standalone images and directives (Markdown), and string-free values (JSON) are copied through without translation. Report `translatableJobs` and `passthroughJobs` to the user.

### `translate` — choose a mode

**Mode A — Pi workers (default; uses the current Pi model, no extra keys).**

1. Claim a batch. Each claim atomically marks its jobs `processing`, so successive claims are disjoint:
   ```bash
   CLI batch claim --work-dir <work-dir> --size <N> --json > <work-dir>/logs/batch-<k>.json
   ```
   Use `--size` 4–8 for Markdown segments and 3–6 for JSON chunks. Stop claiming when `jobs` is empty. Claim 2–4 batches up front when many jobs are pending.
2. Hand each batch to one worker, giving it exactly three absolute paths: the batch file, the worker guide, and the results path `<work-dir>/logs/batch-<k>-results.json`. The worker guide is `references/worker-content.md` (Markdown/prose) or `references/worker-json.md` (JSON) in this skill's folder.
   - With pi-subagents, use the bundled **`pi-translate-worker`** agent and run batches in parallel. Running this skill authorizes that delegation: if only the `subagents_enable` loader is visible, call it first. If `pi-translate-worker` is not listed, use `delegate` with the same three paths.
   - Without subagents, translate each batch yourself: read the guide once, then the batch, and write the results file.
3. Save each results file as soon as it exists:
   ```bash
   CLI batch save --work-dir <work-dir> --file <work-dir>/logs/batch-<k>-results.json --json
   ```
   Exit `1` lists `rejected[]` items with reasons: unknown `job_id`, empty text, text left in the source language, `verified_language` that is not the target, dropped or altered placeholders (`{{var}}`, `{count}`, `%s`, `%d`, `${var}`), or JSON key/type/array-length drift. Fix only those entries (yourself or by re-dispatching them) and save again. Re-saving accepted items is harmless.
4. Repeat until `CLI status --work-dir <work-dir> --json` shows `db.pending == 0` and `db.processing == 0`, then gate `translate`.

If you resume after an interruption and jobs are stuck in `processing` with no worker running, run `CLI reset --work-dir <work-dir> --stale --json` (or add `--reset-stale` to the first claim). It returns *every* `processing` job to `pending`, so never do it while workers are still in flight. Jobs that exhausted their retries show as `failed`; `CLI reset --work-dir <work-dir> --failed --json` makes them claimable again.

**Mode B — direct API runner (optional; for very large files or when the user asks for it).**
Use it when the user passes `--runner api` or asks for API/high-concurrency execution. It needs credentials in the environment: `PI_TRANSLATE_API_BASE` + `PI_TRANSLATE_MODEL` (+ `PI_TRANSLATE_API_KEY`, optional `PI_TRANSLATE_FAST_MODEL`), or one of `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `DASHSCOPE_API_KEY`, `OPENAI_API_KEY`. Local endpoints (`http://localhost…`) need no key.

```bash
CLI run --work-dir <work-dir> --jobs-only --concurrency 15 --json   # translate pending jobs only
CLI gate --work-dir <work-dir> --step translate --json
```

`CLI run --work-dir <work-dir> --json` (without `--jobs-only`) runs every remaining step through the API, gating each one. Per-call overrides: `--model`, `--fast-model`, `--api-base`, `--api-key`, `--max-retries`. Per-stage JSONL logs go to `<work-dir>/logs/` (`api-run.jsonl`, `term-extraction.jsonl`, `term-localization.jsonl`, `translation.jsonl`). If `--jobs-only` reports `failed > 0`, read `translation.jsonl`, then re-run it (failed jobs retry) or finish those jobs in Mode A.

### `assemble` — deterministic, with preservation gates

```bash
CLI assemble --work-dir <work-dir> --json
CLI gate --work-dir <work-dir> --step assemble --json
```

The gate checks DB completeness and the experts contract, then either JSON preservation (valid JSON; identical key paths, array lengths and non-string values; placeholders intact; strings actually translated; no over-escaping) or Markdown preservation (non-empty and actually translated; every passthrough block verbatim; footnote markers, definitions and link URLs intact; placeholders intact; with `pandoc-typst`, also `#index[…]`{=typst}, `{=typst}`, `:::` balance and `{#fig-…}` markers). If it fails, fix the named jobs (re-translate them via a corrected results file and `batch save`), re-run `assemble`, and gate again.

`CLI verify --work-dir <work-dir> --json` runs the same checks read-only at any time without touching `status.json`.

## 5. Completion

Confirm `next` returns `complete: true` (and, if you repaired anything by hand, that `CLI verify --work-dir <work-dir> --json` returns `ok: true`), then report:

- each output path (`<work-dir>/artifacts/<stem>-<code><ext>`, plus copies in `--out-dir`);
- languages, translated vs. passthrough job counts, and any items you repaired;
- where `experts.json` and `glossary.json` live.

## Multi-file projects and books

Translate files one run at a time, each with its own `--work-dir`. After the first run, pass its `<work-dir>/artifacts/glossary.json` to every later run with `--glossary` so terminology stays identical across chapters or locale files. The glossary must contain translations for every target code of the later run. Keep the same `--voice` and format preset across the set.

## Custom formatting guides

For MDX, AsciiDoc, Hugo/Jekyll shortcodes, or house style rules, write a short Markdown guide ("When you see X, do Y; example → result") and pass `--format-guide <file>`. It replaces the preset and is snapshotted into the run at `init`.
