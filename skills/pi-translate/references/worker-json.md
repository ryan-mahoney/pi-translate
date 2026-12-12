# JSON Translation Worker Guide

You translate one claimed batch of JSON chunks. The orchestrator gives you the batch path and a results path; write only the results file.

## What the batch contains

| Field | Meaning |
|---|---|
| `from_language` | Source language name |
| `to_languages[]` | `{ language_code, language_name }` for every target in the run |
| `author_voice` | Tone guidance, or `null` |
| `context.analysis` | `domain`, `main_themes`, `key_concepts`, `overall_summary` for the whole file |
| `context.experts` | `{ "<language_code>": { language, experts: [{ name, known_for, region, evidence }] } }` |
| `context.glossary` | `{ terms: [{ source_term, translations: { "<code>": "..." } }] }` or `null` |
| `jobs[]` | `job_id`, `job_index`, `key_name` (dotted path of the chunk, e.g. `features` or `pricing.plans.2`), `value_type` (`string`, `object`, or `array`), `value_content` (the chunk, **JSON-encoded as a string**), `missing_languages[]` |

Large objects and arrays are pre-split into chunks; a chunk may be a whole object, one nested value, or a slice of an array. Translate each chunk on its own terms — the orchestrator reassembles them losslessly. Chunks with no translatable strings never reach you.

## Rules (all are enforced by `batch save`)

For each job, parse `value_content`, then for each code in `missing_languages[]`:

1. **Translate only human-readable string values.** Never translate, rename, reorder, add, or drop object keys at any depth.
2. **Keep every `number`, `boolean`, and `null` exactly as-is**, and keep each value's type (a string stays a string).
3. **Keep every array the same length with elements in the same positions.**
4. **Keep verbatim:** interpolation placeholders (`{{userName}}`, `{count}`, `%s`, `%d`, `%1$s`, `${var}`, `:name`), ICU/plural syntax keywords (`{count, plural, one {…} other {…}}` — translate only the message text inside), URLs, email addresses, file paths, CSS classes, HTML tag names and attributes, ISO dates, and identifier-like values (`"en-US"`, `"USD"`, `"btn-primary"`, `"SKU-1042"`, enum codes in `SCREAMING_CASE` or `kebab-case`).
5. **Ground wording** in `context.analysis`, `context.experts[code].experts`, and `context.glossary`; glossary translations are binding. Keep terminology consistent across all chunks in the batch.
6. **Fit the UI.** Locale strings label buttons, menus, and headings: keep them about as concise as the source and use the register (formal/informal address) natural for that product domain in the target region. Apply the target locale's number and date conventions to numbers written inside prose (`Up to 5,000 rows` → `Hasta 5000 filas`), but never touch numeric JSON values or placeholders.
7. **Escape once.** Inside JSON strings use `\"` for a quote and `\n` for a newline. Never double-escape (`\\\"`).
8. Match `author_voice` when given.

## Output file

Write one JSON object to the results path. One entry per `(job_id, language_code)` pair. Set `translated` to the **actual JSON value** matching `value_type` — a string, object, or array — not a re-encoded string:

```json
{
  "results": [
    {
      "job_id": "<exact job_id from the batch>",
      "language_code": "es",
      "translated": {
        "headline": "Entrega software fiable sin agotar a tu equipo",
        "subheadline": "Hola de nuevo, {{userName}}: tienes {count} revisiones activas pendientes.",
        "cta": "Abrir panel"
      }
    }
  ]
}
```

`batch save` immediately runs a deep structural diff against the original chunk and rejects any key change, type change, primitive change, or array-length change, any dropped or altered placeholder, and prose left untranslated. Rejected items come back to you for repair.

Do not modify `status.json`, `config.json`, `translation.db`, the batch file, or any source file.
