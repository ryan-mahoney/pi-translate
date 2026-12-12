import { readFile } from "node:fs/promises";
import path from "node:path";

export const FORMAT_PRESETS = {
  standard: `=== FORMATTING GUIDE ===

The source is Markdown (CommonMark / GFM) or rich prose. Follow these rules:

HEADINGS:
Preserve heading levels (#, ##, ###) and translate only the heading text.

EMPHASIZED TEXT & INLINE CODE:
- Translate text inside _italic_, **bold**, ***bold italic***, and ~~strikethrough~~ while keeping markers intact.
- Keep inline code spans (\`code\`) verbatim unless they clearly contain human-facing prose.

LINKS & IMAGES:
- For [link text](url), translate the link text and preserve the URL unchanged.
- Preserve image references and alt/title structure; translate alt text only if the image is inline prose.

FOOTNOTES:
- Preserve footnote reference markers (e.g., [^1], [^note-id]) verbatim.
- For footnote definitions, translate explanatory text while preserving bibliographic citations/URLs.

HTML TAGS & ATTRIBUTES:
- When inline HTML appears (e.g., <span class="caption">Caption text</span>), translate only the human-readable text inside and keep all HTML tags, classes, and attributes unchanged.

LISTS, BLOCKQUOTES, TABLES & RULES:
- Preserve list markers (-, *, 1.), blockquote prefixes (>), table pipe structure (|), and horizontal rules (---) verbatim.

=== END FORMATTING GUIDE ===`,

  "pandoc-typst": `=== FORMATTING GUIDE ===

The source uses Pandoc Markdown with Typst extensions. Follow these rules exactly:

INLINE INDEX MARKERS:
When you see: text\`#index[Term]\`{=typst}
Action: Translate BOTH the visible text AND the term inside the brackets (unless overridden by project rules)
Example: "imposter syndrome\`#index[Imposter syndrome]\`{=typst}"
Becomes: "síndrome del impostor\`#index[Síndrome del impostor]\`{=typst}"
Preserve the exact \`#index[...]\`{=typst} syntax.

FOOTNOTE REFERENCES:
When you see: [^020-1] or similar
Action: Preserve exactly as-is, do not modify.

HTML TAGS:
When you see: <span class="small">_Figure 1.1 — Caption text._</span>
Action: Translate the text inside, keep all HTML tags and attributes unchanged.

PANDOC FENCED DIVS:
When you see ::: info ... ::: or similar callout divs, translate the prose inside and keep the ::: markers and class names unchanged.

EMPHASIZED TEXT:
When you see: _italic_ or **bold** or ***bold italic***
Action: Translate the text, preserve the markdown markers around it.

LINKS:
When you see: [link text](url)
Action: Translate the link text, preserve the URL unchanged.

HORIZONTAL RULES:
When you see: ---
Action: Preserve exactly as-is.

=== END FORMATTING GUIDE ===`,

  plain: `=== FORMATTING GUIDE ===

The source is plain text prose. Preserve paragraph breaks, line structure, numbered/bulleted lists, quotation marks appropriate to the target language, and any template variables (such as {{name}} or {count}) unchanged.

=== END FORMATTING GUIDE ===`,
};

export const BUILTIN_PRESET_NAMES = Object.keys(FORMAT_PRESETS);

export const resolveFormattingGuide = async ({ preset = "standard", customGuidePath = null, baseDir = process.cwd() } = {}) => {
  if (customGuidePath) {
    const resolved = path.resolve(baseDir, customGuidePath);
    const content = await readFile(resolved, "utf8");
    return `=== FORMATTING GUIDE ===\n\n${content.trim()}\n\n=== END FORMATTING GUIDE ===`;
  }
  const guide = FORMAT_PRESETS[preset];
  if (!guide) {
    throw new Error(
      `Unknown format preset '${preset}'. Available presets: ${BUILTIN_PRESET_NAMES.join(", ")}`
    );
  }
  return guide;
};
