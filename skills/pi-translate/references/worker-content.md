# Content / Markdown Translation Worker Guide

You have been given a claimed batch JSON file containing:
- `from_language`, `to_languages`, `author_voice`
- `context.analysis` (macro document summary, themes, key points)
- `context.experts` (3 real regional domain experts per `language_code`)
- `context.glossary` (optional canonical document-wide terminology)
- `context.formatting_guide` (exact Markdown / formatting preservation rules)
- `jobs[]` — each job has `job_id`, `segment_index`, `segment_type`, `segment_content`, `preceding_context`, `following_context`, and `missing_languages[]`

## 3-Stage Per-Segment Method (Follow Carefully)

For each job in `jobs[]`:

1. **Stage A — Term Extraction (once per segment):**
   Identify technical terms, domain jargon, and abstract concepts in `segment_content` (using `preceding_context`, `following_context`, and `context.analysis`). Skip everyday words. Record each as `{ "term": "...", "definition": "One-sentence contextual definition." }`.

2. **Stage B — Regional Term Localization (per `language_code` in `missing_languages`):**
   Using the 3 regional experts for that language (`context.experts[language_code].experts`) and any locked entries in `context.glossary`, decide the most natural, culturally appropriate translation for each extracted term. Respect `context.glossary` verbatim when a term appears there. Record each as `{ "original_term": "...", "localized_term": "...", "context": "brief rationale" }`.

3. **Stage C — Context-Enriched Translation with Self-Verification (per `language_code`):**
   Translate **ONLY `segment_content`** (never include `preceding_context` or `following_context` in the output) into the target language:
   - Meaning-preserving and idiomatic — NOT literal word-for-word translation.
   - Match `author_voice` (or professional, clear, engaging if unspecified).
   - Use every locked translation from `context.glossary` and Stage B's `localized_terms`.
   - Follow `context.formatting_guide` strictly: preserve heading levels (`#`, `##`), bold/italic markers, link URLs (`[translated text](unchanged-url)`), footnote references (`[^id]`), inline code, and HTML tag structure/attributes.
   - **Self-verify** before finalizing: confirm the translation is actually in the target language (never accidentally return unchanged source text).

## Output File Format

Write a single valid JSON file to the output path requested by the orchestrator:

```json
{
  "results": [
    {
      "job_id": "<exact job_id from batch>",
      "language_code": "<language_code>",
      "translated": "<translated markdown segment>",
      "extracted_terms": [
        { "term": "...", "definition": "..." }
      ],
      "localized_terms": [
        { "original_term": "...", "localized_term": "...", "context": "..." }
      ]
    }
  ]
}
```

Do NOT modify `status.json`, `translation.db`, or source files. Write only the requested results JSON file.
