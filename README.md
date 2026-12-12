# pi-translate

**Context-aware, meaning-preserving LLM translation for Markdown/large content files and structured JSON — driven by a Pi skill or a standalone CLI.**

Zero runtime dependencies (Node.js ≥ 22.5, built-in `node:sqlite` and `fetch`). Add it to any repository with `pi install` or `npm install -D`.

---

## Why not just ask an LLM to "translate this file"?

Translating a 15-page chapter or a 2,000-line locale file in one prompt breaks down fast:

- Long outputs get truncated, drop sections, or drift back into the source language.
- Naive chunking loses thematic coherence, so a key term gets three different translations.
- Generic "you are a translator" prompts produce stilted, literal prose instead of the idiom practitioners actually use.
- JSON comes back with translated keys, dropped array elements, mutated numbers, broken placeholders, or over-escaped quotes (`\\\"`).

`pi-translate` runs a deterministic, resumable six-step pipeline instead:

| Step | Kind | What happens |
|---|---|---|
| `analyze` | LLM | Reads the **whole** file first: themes, key points, section summaries (`summary.json`) or domain and key concepts (`analysis.json`). |
| `experts` | LLM | Names **3 real, verifiable native-speaking domain experts** per target language, each with a checkable public `evidence` anchor (`experts.json`), to anchor regional vocabulary and register. |
| `glossary` | LLM, optional | Locks canonical translations for recurring terms and names (`glossary.json`); reusable across chapters and files. |
| `prepare` | code | Splits Markdown into typed segments with a **±1 neighbouring-segment context window**, or JSON into smart byte-bounded chunks; queues them in SQLite. Frontmatter, code, images, directives, and string-free JSON pass through untouched. |
| `translate` | LLM | Markdown: per segment, **(A) term extraction → (B) regional term localization → (C) translation with self-verification**. JSON: string values only, with an immediate structural diff before anything is saved. Pi subagents by default, or a high-concurrency API runner. |
| `assemble` | code | Rebuilds every language in original order and runs mechanical preservation gates. |

Every step is **gated**: `gate` validates its outputs and is the only thing that advances `status.json`. Three consecutive failures lock the step until a human intervenes (`reset --step` or `gate --force`). All work lives in a per-run directory, so you can kill the process and resume with no duplicate work.

---

## Install

### As a Pi package (skill + worker agent)

```bash
# for you, in every project (writes ~/.pi/agent/settings.json)
pi install git:github.com/ryan-mahoney/pi-translate
pi install npm:pi-translate            # once published to npm

# for one project only (writes .pi/settings.json, which you can commit)
pi install -l git:github.com/ryan-mahoney/pi-translate@v0.1.0
pi install -l /abs/path/to/pi-translate  # a local checkout (loaded in place, not copied)

# try it once without installing
pi -e git:github.com/ryan-mahoney/pi-translate
```

A project-local install is just a `packages` entry in `.pi/settings.json`. Pi loads project packages only after you trust the project.

```json
{
  "packages": ["git:github.com/ryan-mahoney/pi-translate@v0.1.0"]
}
```

The package provides:

- the **`pi-translate` skill** (`skills/pi-translate/SKILL.md`), and
- the **`pi-translate-worker` agent** (`agents/pi-translate-worker.md`), which [pi-subagents](https://github.com/nicobailon/pi-subagents) discovers through `"pi": { "subagents": { "agents": ["./agents"] } }` in `package.json`. Without pi-subagents the skill falls back to the generic `delegate` agent or translates inline.

The skill calls the CLI bundled next to it (`bin/pi-translate.mjs`), so no global install or `PATH` setup is needed.

### As an npm dev dependency (CLI + JS API, no Pi required)

```bash
npm install -D pi-translate
npx pi-translate --help
```

Pi does not load skills from `node_modules` on its own. To pin the version in `package.json` **and** use the skill, point the project settings at the installed copy. Relative paths resolve from the `.pi/` directory:

```json
{
  "packages": ["../node_modules/pi-translate"]
}
```

---

## Use it from Pi

Ask in plain language:

> Translate `docs/getting-started.md` into Spanish and Japanese with a clear, friendly developer tone, and put the results in `docs/i18n/`.

> Translate `locales/en.json` into German, French, and Brazilian Portuguese.

> Translate `book/04-feedback-loops.md` into Spanish using the pandoc-typst preset and reuse the glossary from chapter 3.

Or call the skill directly:

```text
/skill:pi-translate docs/guide.md --to es:Spanish,ja:Japanese --voice "friendly, precise" --out-dir docs/i18n
```

The orchestrator runs the pipeline, dispatches claimed batches to `pi-translate-worker` subagents in parallel, saves and validates each result, and reports the output paths. Interrupt it at any point and ask it to resume; it picks up from `status.json` and the SQLite queue.

Add `--runner api` to the request to translate through the API runner below instead of Pi subagents.

---

## Use it from the CLI (API mode)

```bash
# 1. Create a run (Markdown/prose or JSON; mode is detected from the extension)
npx pi-translate init examples/sample-article.md \
  --to es:Spanish,fr:French \
  --voice "Clear, matter-of-fact, friendly engineering guide" \
  --out-dir ./translated

# 2. Run every step against any OpenAI-compatible endpoint
export OPENROUTER_API_KEY=...   # or OPENAI_API_KEY / DEEPSEEK_API_KEY / DASHSCOPE_API_KEY
npx pi-translate run --work-dir .pi-translate/sample-article --concurrency 15

# Inspect or resume an interrupted run (completed work is never redone)
npx pi-translate status --work-dir .pi-translate/sample-article
npx pi-translate run --work-dir .pi-translate/sample-article
```

Outputs land in `<work-dir>/artifacts/<stem>-<code><ext>` (for example `sample-article-es.md`) and are copied to `--out-dir` when given.

### API configuration

| Setting | Flag | Environment |
|---|---|---|
| Endpoint | `--api-base` | `PI_TRANSLATE_API_BASE` |
| Key | `--api-key` | `PI_TRANSLATE_API_KEY` |
| Main model (analysis, experts, glossary, translation) | `--model` | `PI_TRANSLATE_MODEL` |
| Fast model (term extraction and localization) | `--fast-model` | `PI_TRANSLATE_FAST_MODEL` |

With no explicit settings, the first key found picks a provider and default models: `OPENROUTER_API_KEY`, then `DEEPSEEK_API_KEY`, `DASHSCOPE_API_KEY`, `OPENAI_API_KEY`. Local endpoints need no key:

```bash
npx pi-translate run --work-dir .pi-translate/app-locales \
  --api-base http://localhost:11434/v1 --model qwen3:32b --fast-model qwen3:8b --concurrency 8
```

`--concurrency` defaults to 15 for Markdown and 10 for JSON; `--max-retries` (default 5) bounds retries per job.

---

## Multi-file projects and books

Give each file its own run, and pass the first run's glossary to the rest so terminology is identical everywhere:

```bash
# Chapter 3 generates .pi-translate/03-review-culture/artifacts/glossary.json
npx pi-translate init book/03-review-culture.md --to es:Spanish --format-preset pandoc-typst

# Chapter 4 imports it (the glossary step is marked done)
npx pi-translate init book/04-feedback-loops.md --to es:Spanish --format-preset pandoc-typst \
  --glossary .pi-translate/03-review-culture/artifacts/glossary.json
```

The default work directory is `.pi-translate/<file-slug>`. Pass `--work-dir` when two sources share a basename (for example several `en.json` files). An imported glossary must cover every target language of the new run.

## Formatting presets and custom guides

| Preset | Best for |
|---|---|
| `standard` *(default)* | CommonMark/GFM docs, blog posts, READMEs: footnotes, inline HTML, tables, YAML frontmatter |
| `pandoc-typst` | Pandoc + Typst books: `` `#index[...]`{=typst} ``, `#parbreak()`, `::: info` fenced divs, `{#fig-...}` attributes |
| `plain` | Plain-text prose, transcripts, emails, scripts |

For MDX, AsciiDoc, shortcodes, or house style, write a short Markdown guide and pass `--format-guide path/to/guide.md`. It replaces the preset and is snapshotted into the run. See [examples/mdx-format-guide.md](examples/mdx-format-guide.md).

---

## Run directory

```text
.pi-translate/<slug>/
├── config.json              # run configuration (written once by init)
├── status.json              # step state machine (advanced only by gate)
├── translation.db           # SQLite (WAL) job queue and per-language results
├── artifacts/
│   ├── <source-file>        # frozen copy of the source
│   ├── format-guide.md      # snapshot of --format-guide, if given
│   ├── summary.json         # Markdown (analysis.json for JSON)
│   ├── experts.json         # 3 real regional experts per target language
│   ├── glossary.json        # canonical terminology (unless skipped)
│   └── <stem>-<code><ext>   # verified translated outputs
└── logs/                    # Pi mode: claimed batches + worker results; API mode: api-run.jsonl,
                             #   term-extraction.jsonl, term-localization.jsonl, translation.jsonl
```

## CLI reference

All commands accept `--json` for machine-readable stdout and `--flag=value` syntax. Exit codes: `0` success, `1` failure (with `reason` and details), `2` usage error (`reason: "usage-error"` with `--json`).

| Command | Purpose |
|---|---|
| `init <file> --to <langs> [options]` | Create a run. Options: `--from`, `--mode auto\|markdown\|json`, `--voice`, `--format-preset`, `--format-guide`, `--glossary`, `--skip-glossary`, `--max-chunk-bytes` (default 8000; `0` = top-level keys only), `--work-dir`, `--out-dir` |
| `status --work-dir <dir>` | Step states and SQLite job counts |
| `next --work-dir <dir>` | The next step to run, or `complete: true` |
| `prompt --work-dir <dir> --step analyze\|experts\|glossary` | Ready-to-run prompts for the macro LLM steps |
| `submit --work-dir <dir> --step <step> (--file <json> \| --stdin)` | Validate and store an LLM artifact |
| `prepare --work-dir <dir>` | Split and enqueue jobs |
| `batch claim --work-dir <dir> [--size N] [--reset-stale]` | Claim a disjoint batch for a worker |
| `batch save --work-dir <dir> (--file <json> \| --stdin)` | Validate and persist worker results |
| `run --work-dir <dir> [--jobs-only] [--concurrency N] [--max-retries N] [--model m] [--fast-model m] [--api-base url] [--api-key key]` | Run remaining steps (or only `translate` jobs) through an OpenAI-compatible API |
| `assemble --work-dir <dir>` | Rebuild translated outputs |
| `gate --work-dir <dir> --step <step> [--force]` | Validate a step and advance `status.json` |
| `verify --work-dir <dir>` | Run every preservation check read-only, without touching `status.json` |
| `reset --work-dir <dir> [--stale] [--failed] [--step <step>]` | Recover: `processing`→`pending` jobs, retry-exhausted `failed` jobs, or unlock a step |
| `presets` | List built-in formatting presets |
| `--version`, `--help` | Version and usage |

## Programmatic API

```js
import { initRun, runApiPipeline, getStatus } from "pi-translate";

const { workDir } = await initRun({
  sourceFile: "locales/en.json",
  toLanguages: "es:Spanish,ja:Japanese",
  outDir: "locales/translated",
});

const result = await runApiPipeline(workDir, {
  concurrency: 10,
  apiConfig: { model: "gpt-4.1", fastModel: "gpt-4.1-mini" },
});

console.log(result.ok, (await getStatus(workDir)).db);
```

The Pi-mode building blocks (`prepareRun`, `buildStepPrompts`, `submitArtifact`, `claimBatch`, `saveBatchResults`, `assembleRun`, `gateStep`) and the splitters (`segmentMarkdown`, `decomposeJson`, `reassembleJson`, `compareJsonStructure`) are exported too.

## Examples

[examples/](examples/README.md) contains realistic inputs: a short engineering article, a Pandoc/Typst book chapter, an MDX docs page with a custom formatting guide, and two locale files (one small, one deeply nested with ICU plurals, placeholders, HTML, and dotted keys).

See [docs/methodology.md](docs/methodology.md) for the methodology and every gate invariant.

## License

MIT
