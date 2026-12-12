# Translation methodology and architecture

`pi-translate` generalizes a multi-stage translation pipeline first built for long-form technical books (Pandoc + Typst) and large structured competency datasets (JSON). This document explains why each stage exists and which invariants the gates enforce.

## 1. Code owns state, agents own craft

| Owned by code (deterministic) | Owned by LLMs (craft) |
|---|---|
| `config.json` (written once by `init`) | Whole-document analysis |
| `status.json` (advanced **only** by `gate`) | Choosing real regional experts |
| Splitting, SQLite queueing, passthrough | Glossary decisions |
| Structural validation on every save | Term extraction and localization |
| Reassembly and preservation gates | Natural, meaning-preserving translation |

An orchestrating agent (the Pi skill) or the API runner asks the CLI what to do next (`next`), produces an artifact, and asks the CLI to validate it (`submit`, `batch save`, `gate`). Neither ever edits state files. This separation makes runs resumable, auditable, and safe to interrupt, and it lets cheap code catch the mistakes LLMs predictably make.

## 2. Macro context before micro translation

Translating paragraph 47, or the key `onboarding.emptyState`, in isolation produces tonal drift and literalism. `analyze` reads the whole file first:

- **Markdown:** `summary.json` — `title`, `main_themes` (1–10), `key_points`, `section_summaries[{section, summary}]`, `overall_summary` (≥ 40 chars).
- **JSON:** `analysis.json` — `domain`, `main_themes` (2–8), `key_concepts`, `overall_summary` (≥ 40 chars).

This summary travels with every translation job.

## 3. Real regional domain experts, not personas

"Translate to Spanish" yields generic translationese. "Translate as Spanish-speaking practitioners in developer tooling would say it" yields usable prose. `experts` names **three real, verifiable native-speaking experts** per target language: practitioners, authors, or academics in the document's domain, from the language's regions. Every downstream prompt cites them, which steers vocabulary (`despliegue` vs. `deployment`), register (`tú` vs. `usted`), and regional variants. Fictional personas are rejected by the skill's instructions, and each expert must carry an `evidence` anchor (a named book, organization and role, project, or URL) that a reviewer can check; when a web search tool is available the orchestrator searches every expert before submitting. The gate enforces the shape (exactly 3 per language, non-empty `name` and `region`, concrete `known_for` and `evidence` of at least 10 chars each).

## 4. Two-level terminology synchronization

1. **Document/project level — `glossary.json` (optional).** Canonical translations for recurring terms, product names, and coined phrases, one per target language. A glossary from one run can be imported into the next (`--glossary`), so a 20-chapter book or a set of locale files shares one vocabulary.
2. **Segment level — the 3-stage Markdown pipeline.**
   - **Stage A, term extraction** (fast model, once per segment): technical terms and abstract concepts in the segment, each with a one-sentence contextual definition.
   - **Stage B, regional term localization** (fast model, per language): how the experts would say each term; glossary entries are binding.
   - **Stage C, translation with self-verification** (main model, per language): the segment plus its neighbours (`preceding_context`, `following_context`), the summary, author voice, experts, glossary, localized terms, and formatting guide. The model returns `{"translated": "...", "verified_language": "<Language>"}`; the explicit language confirmation and an untranslated-text check catch silent source-language passthrough.

Stages A and B are best-effort: a failure there degrades to translation without localized terms rather than failing the job.

## 5. Lossless smart decomposition and zero-cost passthrough

**Markdown.** Blocks split on blank lines, except that YAML frontmatter and fenced code blocks (including ones containing blank lines) stay atomic. Each segment is typed (`frontmatter`, `heading`, `paragraph`, `code_block`, `image`, `directive`). Frontmatter, code, standalone images, and standalone directives (for example `` `#index[...]`{=typst} `` on its own line or a raw ```` ```{=typst} ```` block) are marked passthrough and copied verbatim into every language during `prepare`, at no LLM cost. Translatable segments carry a ±1 sliding context window.

**JSON.** One job per top-level key by default. When a nested object or array exceeds `--max-chunk-bytes` (default 8000), it is subdivided recursively: objects by key, arrays by index slices (`{ kind: "array-slice", path, start, end }`). Every chunk stays small enough for reliable output, and `reassembleJson` rebuilds the exact hierarchy and key order. Numbers, booleans, nulls, and subtrees with no strings pass through. `--max-chunk-bytes 0` disables subdivision (top-level keys only).

## 6. Validation at save time and at the end

Problems are caught as early as possible.

**On every `batch save` (Pi mode) and every API job:**

- the result names a known job and target language and is non-empty;
- the text is not left in the source language, and any `verified_language` matches the target;
- placeholders (`{{var}}`, `{count}`, `%s`, `%d`, `${var}`) survive unchanged;
- JSON values pass a deep structural diff (`compareJsonStructure`): same key paths, same array lengths, same types, same non-string primitives.

Rejected items are reported individually; accepted items are saved, so a single bad item never discards a batch.

**At the `assemble` gate (and read-only via `verify`):**

| Check | Invariant |
|---|---|
| `db-completeness` | Every job is `complete` and has a result for every target language. |
| `experts-contract` | Exactly 3 experts per language with `name`, `region`, and `known_for` and `evidence` of at least 10 chars each. |
| `json-preservation` | Each output is valid JSON with source-identical key paths, array lengths, and non-string values; placeholders intact; strings translated; no `\\\"` over-escaping. |
| `markdown-preservation` | Each output is non-empty and translated; passthrough blocks verbatim; footnote markers, footnote definitions, and link URLs intact (with matching counts); placeholders intact. With the `pandoc-typst` preset, also `#index[...]`{=typst} and `{=typst}` markers, balanced `:::` fenced divs, `{#fig-...}` attributes, and `<span>` captions. |

## 7. Three-strike lockout

Each failed `gate` increments a step's `consecutiveFailures`. On the third, the step becomes `failed` and `next` returns `reason: "task-failed"`, which stops autonomous loops from burning tokens on a problem they cannot fix. Recovery is explicit: fix the cause, then `reset --step <step>` or `gate --force`.

## 8. Two runners, one state machine

- **Pi mode (default).** The orchestrator claims disjoint batches (`batch claim` atomically marks jobs `processing`), hands each to a fresh `pi-translate-worker` subagent with only the batch file and a worker guide, and saves results with `batch save`. No API keys beyond Pi's own model access.
- **API mode.** `run` executes the same steps against any OpenAI-compatible endpoint with bounded concurrency (15 for Markdown, 10 for JSON by default) and per-job retries, writing per-stage JSONL logs to `logs/`.

Both modes write the same SQLite tables and pass the same gates, so a run can start in one mode and finish in the other.
