# Custom formatting guide: MDX documentation pages

The source is MDX (Markdown + JSX components) for a documentation site. Follow these rules exactly.

JSX COMPONENTS:
When you see: <Callout type="tip">Use the CLI for bulk imports.</Callout>
Action: Translate only the text between the tags. Keep the tag name, every attribute name, and every attribute value unchanged.
Example: <Callout type="tip">Use the CLI for bulk imports.</Callout>
Becomes (Spanish): <Callout type="tip">Usa la CLI para importaciones masivas.</Callout>

SELF-CLOSING COMPONENTS:
When you see: <ApiBadge method="POST" path="/v1/invoices" />
Action: Preserve exactly as-is.

USER-FACING ATTRIBUTES:
Only these attributes contain reader-facing text and must be translated: title="...", label="...", alt="...".
Example: <Tab label="Command line">
Becomes (French): <Tab label="Ligne de commande">

JSX EXPRESSIONS AND IMPORTS:
Lines starting with import or export, and anything inside { curly braces }, are code. Preserve them exactly.

PRODUCT VOCABULARY:
- "Northwind Ledger" is a product name: never translate it.
- "workspace" is a product concept: always use the glossary translation.
- Keep UI labels that appear in **bold** consistent with the app's own locale strings when the glossary provides them.

HEADINGS, LINKS, CODE:
Preserve heading levels, keep every URL unchanged, and keep inline code and fenced code verbatim.
