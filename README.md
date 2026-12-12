# pi-translate

**Context-aware, meaning-preserving LLM translation for Markdown/large content files and structured JSON — orchestrated by a simple Pi skill or standalone CLI.**

Zero runtime dependencies (built on Node.js native `node:sqlite` and `fetch`). Drop it into any repository via `pi install` or `npm install -D`.

---

## Why not just ask an LLM to "translate this file"?

Translating a 15-page Markdown chapter or a 2,000-line JSON file in one prompt breaks down fast:
- Long outputs get truncated, drop sections, or silently drift back into the source language.
- Splitting naively into chunks destroys thematic coherence and causes key technical terms to be translated three different ways across paragraphs.
- Generic "you are a translator" prompts produce stilted, literal translations instead of domain-idiomatic prose.
- Structured JSON files suffer broken escaping (`\\\"`), translated object keys, dropped array elements, or mutated numbers/booleans.

**`pi-translate`** solves this with a deterministic, resumable 6-stage pipeline:

1. **Macro Analysis (`analyze`)** — Reads the whole document or JSON first to extract domain, themes, narrative arc, and key concepts (`summary.json` / `analysis.json`).
2. **Real Regional Domain Experts (`experts`)** — Identifies **3 real, verifiable native-speaking thought leaders** per target language grounded in the document's domain (`experts.json`) to anchor cultural framing and domain vocabulary.
3. **Optional Canonical Glossary (`glossary`)** — Locks consistent translations for recurring terms, product names, and coined phrases (`glossary.json`) — reusable across chapters or multiple files via `--glossary`.
4. **Smart Decomposition & Passthrough (`prepare`)** —
   - **Markdown / Prose:** Splits into typed segments with a **±1 sliding context window** (`preceding_context`, `following_context`) while keeping YAML frontmatter and fenced code blocks (even with blank lines) intact. Code blocks, images, frontmatter, and directives pass through verbatim with zero LLM calls.
   - **JSON:** Decomposes by top-level key and automatically subdivides oversized nested objects or arrays (`--max-chunk-bytes`, default 8 KB) into lossless reassemblable chunks. Numbers, booleans, nulls, and string-free subtrees pass through verbatim.
5. **Context-Enriched Resumable Translation (`translate`)** —
   - **Markdown / Prose:** Runs a **3-stage per-segment pipeline** — *(A) Term extraction → (B) Regional term localization guided by experts + glossary → (C) Meaning-preserving translation* with ±1 context, author voice, pluggable formatting guide, and language self-verification.
   - **JSON:** Translates string values only with strict key/type/placeholder preservation, escape sanitization (`\\\"` → `\"`), and immediate structural diff validation before persisting to SQLite.
   - All progress persists in a WAL-mode **SQLite queue (`translation.db`)** — kill and resume anytime with zero duplicate work.
6. **Deterministic Reassembly & Preservation Gates (`assemble` + `gate`)** — Reassembles in exact original order, checks `gaps == 0`, and enforces mechanical gates (`db-completeness`, `experts-contract`, deep `json-preservation`, and `markdown-preservation`) with 3-strike lockout protection.

---

## Install in Any Project

### Option 1: As a Pi Package (Recommended for Pi users)

```bash
pi install git:github.com/ryan-mahoney/pi-translate
# or once published to npm:
# pi install npm:pi-translate
```

Then ask Pi naturally in any project:

> "Translate `docs/getting-started.md` into Spanish and Japanese with a clear, friendly developer tone and put the outputs in `docs/i18n/`."

> "Translate `locales/en.json` into German, French, and Brazilian Portuguese."

Or invoke the skill directly with `/skill:pi-translate`.

By default, the Pi orchestrator dispatches work to **Pi subagents** (or runs inline if subagents aren't installed) — **no extra API keys or SDK setup required**. For huge books or multi-megabyte JSON files, you can opt into the high-concurrency OpenAI-compatible API runner (`--runner api`).

### Option 2: As an npm CLI / DevDependency (Works without Pi)

```bash
npm install -D pi-translate
# or run via npx:
npx pi-translate --help
```

Requires **Node.js >= 22.5** (uses built-in `node:sqlite` and `fetch` — zero native builds, zero external dependencies).

---

## Quickstart (CLI + Direct API Mode)

```bash
# 1. Initialize a Markdown or JSON translation run
pi-translate init examples/sample-article.md \
  --to es:Spanish,fr:French \
  --voice "Clear, matter-of-fact, friendly engineering guide" \
  --out-dir ./translated

# 2. Run the full 6-stage pipeline with any OpenAI-compatible provider
export OPENROUTER_API_KEY=...   # or OPENAI_API_KEY / DEEPSEEK_API_KEY / DASHSCOPE_API_KEY
pi-translate run --work-dir .pi-translate/sample-article --concurrency 15

# Check status or resume an interrupted run
pi-translate status --work-dir .pi-translate/sample-article
pi-translate run --work-dir .pi-translate/sample-article
```

### Custom OpenAI-Compatible Endpoint (Ollama, vLLM, LiteLLM, Alibaba, etc.)

```bash
pi-translate run --work-dir .pi-translate/sample-locales \
  --api-base http://localhost:11434/v1 \
  --model qwen3:32b \
  --fast-model qwen3:8b \
  --concurrency 8
```

### Reusing a Glossary Across Chapters / Files

```bash
# Chapter 1 generates .pi-translate/chapter-01/artifacts/glossary.json
pi-translate init book/01-intro.md --to es:Spanish --format-preset pandoc-typst

# Chapter 2 reuses the exact same canonical glossary
pi-translate init book/02-architecture.md --to es:Spanish \
  --format-preset pandoc-typst \
  --glossary .pi-translate/01-intro/artifacts/glossary.json
```

---

## Formatting Presets & Custom Guides

| Preset | Best For |
|---|---|
| `standard` *(default)* | CommonMark / GFM Markdown, docs, blog posts, READMEs, footnotes, inline HTML, YAML frontmatter |
| `pandoc-typst` | Books built with Pandoc + Typst (`#index[...]{=typst}`, `#parbreak()`, `::: info` callouts, `{#fig-...}`) |
| `plain` | Plain text prose, transcripts, emails, scripts |

Need custom rules (MDX components, AsciiDoc, custom shortcodes)? Pass `--format-guide path/to/your-guide.md`.

---

## Workdir Layout

Every run lives in its own isolated, resumable directory (default `.pi-translate/<slug>/`):

```text
.pi-translate/<slug>/
├── config.json          # Immutable run configuration
├── status.json          # Pipeline state machine (written solely by `gate`)
├── translation.db       # SQLite WAL job queue & per-unit results
├── artifacts/
│   ├── <source-file>    # Frozen copy of source input
│   ├── summary.json     # (Markdown) or analysis.json (JSON)
│   ├── experts.json     # 3 real regional domain experts per target language
│   ├── glossary.json    # Canonical terminology table (unless skipped)
│   └── <stem>-<lang>.<ext>  # Verified assembled translations
└── logs/                # Claimed worker batch files (Pi subagent mode)
```

---

## CLI Command Reference

| Command | Purpose |
|---|---|
| `pi-translate init <file> --to <langs>` | Create a new resumable translation workdir |
| `pi-translate status --work-dir <dir>` | Inspect step states and SQLite job progress |
| `pi-translate next --work-dir <dir> --json` | Get the next authoritative step to execute |
| `pi-translate prompt --work-dir <dir> --step <analyze\|experts\|glossary> --json` | Emit ready-to-run prompts for macro LLM steps |
| `pi-translate submit --work-dir <dir> --step <step> --file <json>` | Validate & save an LLM artifact |
| `pi-translate prepare --work-dir <dir>` | Deterministically split & enqueue SQLite jobs |
| `pi-translate batch claim --work-dir <dir> --size 6 --json` | Claim a disjoint batch for a Pi subagent worker |
| `pi-translate batch save --work-dir <dir> --file <results.json>` | Validate & persist worker translations to SQLite |
| `pi-translate run --work-dir <dir> [--jobs-only]` | Run via OpenAI-compatible API with bounded concurrency |
| `pi-translate assemble --work-dir <dir>` | Deterministically reassemble target outputs |
| `pi-translate gate --work-dir <dir> --step <step>` | Validate outputs & advance `status.json` (3-strike lockout) |
| `pi-translate presets` | List built-in formatting presets |

---

## Programmatic API

```js
import { initRun, runApiPipeline, getStatus } from "pi-translate";

const { workDir } = await initRun({
  sourceFile: "locales/en.json",
  toLanguages: "es:Spanish,ja:Japanese",
  outDir: "locales",
});

const result = await runApiPipeline(workDir, {
  concurrency: 10,
  apiConfig: { model: "gpt-4.1", fastModel: "gpt-4.1-mini" },
});
```

See [docs/methodology.md](docs/methodology.md) for a full technical explanation of the translation methodology and gate invariants.

## License

MIT
