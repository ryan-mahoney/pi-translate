# JSON Translation Worker Guide

You have been given a claimed batch JSON file containing:
- `from_language`, `to_languages`, `author_voice`
- `context.analysis` (`domain`, `main_themes`, `key_concepts`, `overall_summary`)
- `context.experts` (3 real regional domain experts per `language_code`)
- `context.glossary` (optional canonical terminology)
- `jobs[]` — each job has `job_id`, `job_index`, `key_name`, `value_type`, `value_content` (JSON-encoded), and `missing_languages[]`

## Strict JSON Translation Rules

For each job in `jobs[]` and each `language_code` in `missing_languages[]`:

1. **Translate ONLY human-readable string values** from `from_language` into the target language — **NEVER translate object keys**.
2. Every object key at every nesting depth MUST remain byte-for-byte identical to the source.
3. Preserve all `number`, `boolean`, and `null` values completely unchanged.
4. Preserve all array lengths and element positions identically.
5. Preserve interpolation placeholders (`{{name}}`, `{count}`, `%s`, `%d`, `${var}`), URLs, identifiers/codes (e.g., ISO dates, enum codes when obvious), and HTML tag names/attributes unchanged.
6. Ground phrasing and domain terminology in `context.analysis`, `context.experts[language_code].experts`, and `context.glossary`.
7. Use standard JSON escaping (`\"` for quotes inside strings) — never over-escape (`\\\"`).
8. Match `author_voice` if specified.

## Output File Format

Write a single valid JSON file to the output path requested by the orchestrator. Set `"translated"` to the actual JSON value (string, object, or array matching `value_type`):

```json
{
  "results": [
    {
      "job_id": "<exact job_id from batch>",
      "language_code": "<language_code>",
      "translated": "<translated string OR { ... } OR [ ... ] matching value_type>"
    }
  ]
}
```

Note: The orchestrator's `batch save` command immediately runs a deep structural diff (`compareJsonStructure`) against the original `value_content` and will reject any key rename, missing key, array length mismatch, or type change.

Do NOT modify `status.json`, `translation.db`, or source files. Write only the requested results JSON file.
