# Translation Methodology & Architecture

`pi-translate` extracts and generalizes the multi-stage translation architecture originally pioneered for long-form technical books and structured competency JSON datasets.

## Design Principles

1. **Code owns state, agents own craft.**
   - Only `init` creates `status.json`; only `gate` mutates task state in `status.json`.
   - Only deterministic code performs splitting, SQLite queueing, passthrough handling, reassembly, and structural preservation verification.
   - LLMs / Pi subagents focus strictly on comprehension, cultural/domain framing, terminology, and natural prose.

2. **Macro context before micro translation.**
   - Translating paragraph 47 or JSON key `onboarding.emptyState` in isolation leads to tonal drift and awkward literalism.
   - `analyze` builds a structured map of the whole file first (`summary.json` for Markdown, `analysis.json` for JSON).

3. **Real regional domain experts (not generic personas).**
   - Prompting "translate to Spanish" yields generic translationese.
   - Grounding each target language in 3 real, verifiable native-speaking thought leaders from the document's domain (`experts.json`) produces terminology and idiom choices that read naturally to practitioners in that field.

4. **Two-level terminology synchronization.**
   - **Document/project level (`glossary.json`):** Optional upfront glossary locking canonical translations for recurring terms across an entire document or multi-chapter book.
   - **Segment level (Markdown Stage A + Stage B):** Before translating each paragraph, a fast pass extracts segment-specific technical jargon with 1-sentence contextual definitions, then localizes those terms per language guided by the regional experts and canonical glossary.
   - **Stage C (Translation + Self-Verification):** The main translation call receives the focus segment, ±1 neighboring segments (`preceding_context`, `following_context`), macro summary, author voice, regional experts, canonical glossary, localized terminology, and formatting guide — and must return `{"translated": "...", "verified_language": "<Language>"}` to prevent accidental source-language passthrough.

5. **Lossless smart decomposition & zero-cost passthrough.**
   - **Markdown:** Splits on `\n\n` while keeping YAML frontmatter and fenced code blocks (even those containing internal blank lines) intact as single atomic blocks. Frontmatter, code blocks, standalone images, and standalone directives are marked `passthrough = 1` and copied verbatim into every target language during `prepare`.
   - **JSON:** Emits one job per top-level key by default. When a nested object or array exceeds `--max-chunk-bytes` (default `8000` bytes), it recursively subdivides objects by key and arrays by index slices (`{ kind: "array-slice", path, start, end }`) so every chunk stays small enough for reliable LLM output while `reassembleJson` reconstructs the exact original hierarchy and key order. Numbers, booleans, nulls, and containers with no translatable strings pass through verbatim.

6. **Mechanical preservation gates with 3-strike lockout.**
   - `experts-contract`: Every target language has exactly 3 real experts with `known_for >= 10` chars and non-empty `region`.
   - `db-completeness`: Every job in SQLite has `status = 'complete'` and every `(job_id, language_code)` result exists.
   - `json-preservation`: Deep recursive structural diff (`compareJsonStructure`) verifies every object key path, array length, and non-string primitive (`number`, `boolean`, `null`) matches the source byte-for-byte, with valid JSON and zero `\\\"` over-escaping.
   - `markdown-preservation`: Verifies non-empty output, not byte-identical to source, every passthrough code block preserved verbatim, and footnote references / link URLs intact.
   - Three consecutive gate failures lock a step as `failed` (`task-failed-locked`), stopping autonomous loops until a human or explicit `--force` recovers it.
