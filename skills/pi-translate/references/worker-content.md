# Content / Markdown Translation Worker Guide

You translate one claimed batch of Markdown/prose segments. The orchestrator gives you the batch path and a results path; write only the results file.

## What the batch contains

| Field | Meaning |
|---|---|
| `from_language` | Source language name (e.g. `English`) |
| `to_languages[]` | `{ language_code, language_name }` for every target in the run |
| `author_voice` | Tone guidance, or `null` (then: professional, clear, engaging) |
| `context.analysis` | Whole-document summary: `title`, `main_themes`, `key_points`, `section_summaries`, `overall_summary` |
| `context.experts` | `{ "<language_code>": { language, experts: [{ name, known_for, region, evidence }] } }` — 3 real regional domain experts per language |
| `context.glossary` | `{ terms: [{ source_term, translations: { "<code>": "..." }, notes? }] }` or `null` |
| `context.formatting_guide` | Exact formatting preservation rules for this run (preset or custom guide) |
| `jobs[]` | `job_id`, `segment_index`, `segment_type` (`heading` or `paragraph`; lists, tables, blockquotes, callouts arrive as `paragraph`), `segment_content`, `preceding_context`, `following_context`, `missing_languages[]` |

Passthrough content (frontmatter, fenced code, standalone images and directives) never reaches you.

## Method: three stages per segment

For each job:

**Stage A — Term extraction (once per segment).**
Using `segment_content`, its neighbours, and `context.analysis`, list the technical terms, domain jargon, and abstract concepts a translator could get wrong. Skip everyday words. Record each as `{ "term": "...", "definition": "One-sentence contextual definition." }`. An empty list is fine for simple segments.

**Stage B — Regional term localization (per code in `missing_languages`).**
Decide how practitioners in that language actually say each term, as the three experts in `context.experts[code].experts` would. A `context.glossary` entry for the term is binding: use its translation verbatim. Record each as `{ "original_term": "...", "localized_term": "...", "context": "short rationale" }`.

**Stage C — Context-enriched translation (per code in `missing_languages`).**
Translate **only `segment_content`**. The neighbours are there for coherence (pronouns, connectives, running terminology) and must never appear in your output.

- Preserve meaning, not word order. Write what a native expert would write, not a literal gloss.
- Match `author_voice`.
- Use every glossary translation and every Stage B `localized_term` consistently.
- Follow `context.formatting_guide` exactly. In every preset this means:
  - heading markers (`#`, `##`) stay at the same level; translate only the heading text;
  - bold/italic/strikethrough markers stay around the translated words;
  - `[link text](url)` — translate the text, keep the URL byte-for-byte;
  - footnote markers `[^id]` and definition labels `[^id]:` stay verbatim;
  - inline code stays verbatim unless it is clearly human prose;
  - HTML tags and attributes stay unchanged; translate only the visible text;
  - list markers, numbering, table pipes and column counts, blockquote `>` prefixes, and line breaks inside the segment stay as they are;
  - placeholders such as `{{name}}`, `{count}`, `%s`, `%d`, `${var}` stay verbatim;
  - Pandoc/Typst markers (`` `#index[...]`{=typst} ``, `::: info` fences, `{#fig-id}` attributes) keep their exact syntax; follow the guide on whether bracketed index terms are translated.
- Use the target language's punctuation and quotation conventions (e.g. `«…»` in French, `¿…?` in Spanish).
- Apply the target locale's number, decimal, date, and unit conventions in prose: `5,000 rows` → `5000 filas` / `5.000 filas` in Spanish (never `5,000`, which reads as a decimal), `3.5 hours` → `3,5 horas`, `January 15, 2026` → `15 de enero de 2026`. Never change numbers inside code, inline code, URLs, or placeholders.
- **Self-verify** before writing: the text is in the target language, nothing from the neighbours leaked in, every URL, footnote marker, and placeholder from the source is present.

## Output file

Write one JSON object to the results path. One entry per `(job_id, language_code)` pair:

```json
{
  "results": [
    {
      "job_id": "<exact job_id from the batch>",
      "language_code": "es",
      "translated": "## Medir resultados, no entregables\n\nEnviar cuarenta *pull requests* …",
      "verified_language": "Spanish",
      "extracted_terms": [
        { "term": "cycle time", "definition": "Elapsed time from starting work on a change to delivering it." }
      ],
      "localized_terms": [
        { "original_term": "cycle time", "localized_term": "tiempo de ciclo", "context": "Standard term in Spanish-speaking agile teams." }
      ]
    }
  ]
}
```

- `translated` is a JSON string: escape newlines as `\n` and quotes as `\"`, nothing more.
- `verified_language` is the target `language_name` you confirmed in Stage C.
- `extracted_terms` and `localized_terms` are optional but recommended; they are stored for audit.

`batch save` rejects, per item: empty or missing translations, text left in the source language, a `verified_language` that is not the target, and dropped or altered placeholders. The orchestrator sends rejected items back to you for repair.

Do not modify `status.json`, `config.json`, `translation.db`, the batch file, or any source file.
