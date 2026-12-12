# Examples

Realistic inputs for trying `pi-translate` and for end-to-end checks.

| File | Mode | Exercises |
|---|---|---|
| [sample-article.md](sample-article.md) | Markdown, `standard` | YAML frontmatter, headings, bold/italic, a link, a footnote, a fenced code block containing a blank line |
| [book-chapter-pandoc.md](book-chapter-pandoc.md) | Markdown, `pandoc-typst` | Inline and standalone `` `#index[...]`{=typst} `` markers, ```` ```{=typst} ```` raw blocks, `::: info` / `::: warning` fenced divs, `{#fig-...}` and `{#ch-...}` attributes, a `<span class="small">` caption, a table, a numbered list, a blockquote, two footnotes, a shell code block |
| [getting-started.mdx](getting-started.mdx) + [mdx-format-guide.md](mdx-format-guide.md) | Markdown, custom guide | MDX imports, JSX components with translatable and non-translatable attributes, tabs, a self-closing component, product names that must stay untranslated |
| [sample-locales.json](sample-locales.json) | JSON | Small UI locale file: nested objects, an array of objects, numbers, booleans, `null`, `{{userName}}` and `{count}` placeholders |
| [app-locales.json](app-locales.json) | JSON | Larger, deeply nested app locale: dotted keys (`auth.login.title`), numeric-string keys (`"404"`), `$schema`, empty `{}` and `[]`, ICU plurals, `%d` / `%s` / `${paymentUrl}` / `{{var}}` placeholders, inline HTML with attributes, enum-style keys, SKUs, URLs, multi-line strings |

`sample-article.md` and `sample-locales.json` are used by the test suite; keep them stable.

## Try them

From Pi (with the package installed):

```text
/skill:pi-translate examples/book-chapter-pandoc.md --to es:Spanish --format-preset pandoc-typst --voice "Warm, direct, practical engineering-management book"
/skill:pi-translate examples/app-locales.json --to de:German,pt-br:Brazilian Portuguese
/skill:pi-translate examples/getting-started.mdx --to fr:French --format-guide examples/mdx-format-guide.md
```

From the CLI in API mode:

```bash
npx pi-translate init examples/app-locales.json --to es,fr --max-chunk-bytes 600 --work-dir .pi-translate/app-locales
npx pi-translate run --work-dir .pi-translate/app-locales
npx pi-translate verify --work-dir .pi-translate/app-locales --json
```

`--max-chunk-bytes 600` forces smart chunking on `app-locales.json`, so you can see nested objects and array slices split into separate jobs and reassembled.
