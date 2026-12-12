import { NON_TRANSLATABLE_MARKDOWN_TYPES } from "../constants.mjs";

const isBlankLine = (line) => /^[ \t]*$/.test(line);

/**
 * CommonMark opening fence matcher:
 * - Backtick fences (```+) forbid backticks anywhere in the info string (prevents
 *   inline code like ```foo``` at start of a line from opening a fenced block).
 * - Tilde fences (~~~+) allow any info string.
 */
const matchOpenFence = (line) => {
  const bt = line.match(/^(\s*)(`{3,})([^`]*)$/);
  if (bt) return { indent: bt[1], char: "`", len: bt[2].length };
  const ti = line.match(/^(\s*)(~{3,})(.*)$/);
  if (ti) return { indent: ti[1], char: "~", len: ti[2].length };
  return null;
};

const isCloseFence = (line, char, len) => {
  const re = new RegExp(`^\\s*${char}{${len},}[ \\t]*$`);
  return re.test(line);
};

const matchPandocDivOpen = (line) => /^(\s*)(:{3,})[ \t]*(\S.*)$/.test(line);
const isPandocDivClose = (line) => /^\s*:{3,}[ \t]*$/.test(line);

/**
 * Look ahead from a Pandoc fenced div opening line (`::: info`) to find its
 * matching closing `:::` line, respecting nested divs and inner fenced code blocks.
 * Returns -1 if unclosed so an orphan `:::` never swallows the rest of the file.
 */
const findMatchingPandocDivClose = (lines, startIdx) => {
  let depth = 1;
  let inFence = false;
  let fenceChar = null;
  let fenceLen = 0;

  for (let j = startIdx + 1; j < lines.length; j += 1) {
    const line = lines[j];
    if (inFence) {
      if (isCloseFence(line, fenceChar, fenceLen)) {
        inFence = false;
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const fm = matchOpenFence(line);
    if (fm) {
      inFence = true;
      fenceChar = fm.char;
      fenceLen = fm.len;
      continue;
    }

    if (matchPandocDivOpen(line)) {
      depth += 1;
    } else if (isPandocDivClose(line)) {
      depth -= 1;
      if (depth === 0) return j;
    }
  }

  return -1;
};

/**
 * Detect dominant line ending style ("\r\n" for CRLF files, "\n" otherwise).
 */
export const detectLineEnding = (rawContent) =>
  String(rawContent ?? "").includes("\r\n") ? "\r\n" : "\n";

/**
 * Strip inline Typst index markers solely for block classification (content itself stays intact).
 */
export const stripTypstIndexMarkers = (content) =>
  content.replace(/`#index\[[^\]]+\]`\{=typst\}/g, "").trim();

const consumeSeparatorAfter = (lines, nextIdx) => {
  if (nextIdx >= lines.length) {
    return { separator: "", nextIndex: nextIdx };
  }
  let j = nextIdx;
  while (j < lines.length && isBlankLine(lines[j])) {
    j += 1;
  }
  if (j === lines.length) {
    // Trailing newline(s) / blank lines at EOF
    return {
      separator: `\n${lines.slice(nextIdx, j).join("\n")}`,
      nextIndex: j,
    };
  }
  if (j === nextIdx) {
    // Adjacent block with no intervening blank line
    return { separator: "\n", nextIndex: j };
  }
  // One or more blank lines between blocks
  return {
    separator: `\n${lines.slice(nextIdx, j).join("\n")}\n`,
    nextIndex: j,
  };
};

/**
 * Split a Markdown / prose document into ordered blocks while preserving:
 * - YAML frontmatter (even without a blank line after it)
 * - Fenced code blocks (backticks & tildes, nested fences, internal blank lines)
 * - Balanced Pandoc fenced divs (`::: info ... :::`) with internal blank lines
 * - Exact inter-block blank lines and trailing newlines via per-block `separator`
 * - Whitespace-only files as a single passthrough block
 *
 * Guarantee:
 *   blocks.map(b => b.content + b.separator).join("") === rawContent.replace(/\r\n/g, "\n")
 */
export const splitMarkdownBlocks = (rawContent) => {
  const normalized = String(rawContent ?? "").replace(/\r\n/g, "\n");
  if (normalized.length === 0) return [];

  // Whitespace-only file: emit one lossless passthrough directive block
  if (normalized.trim().length === 0) {
    return [{ content: normalized, forcedType: "directive", separator: "" }];
  }

  const lines = normalized.split("\n");
  const blocks = [];
  let i = 0;

  // 0. Preserve any leading blank lines before the first block
  if (isBlankLine(lines[0])) {
    let j = 0;
    while (j < lines.length && isBlankLine(lines[j])) j += 1;
    blocks.push({
      content: lines.slice(0, j).join("\n"),
      forcedType: "directive",
      separator: j < lines.length ? "\n" : "",
    });
    i = j;
  }

  // 1. Optional leading YAML frontmatter (--- ... --- or ...)
  if (i === 0 && lines[0] === "---") {
    let closeIdx = -1;
    for (let j = 1; j < lines.length; j += 1) {
      if (lines[j] === "---" || lines[j] === "...") {
        closeIdx = j;
        break;
      }
    }
    if (closeIdx !== -1) {
      const inner = lines.slice(1, closeIdx);
      const looksLikeYaml =
        inner.length === 0 ||
        inner.some((l) => /^[a-zA-Z0-9_-]+\s*:/.test(l.trim()));
      if (looksLikeYaml) {
        const sep = consumeSeparatorAfter(lines, closeIdx + 1);
        blocks.push({
          content: lines.slice(0, closeIdx + 1).join("\n"),
          forcedType: "frontmatter",
          separator: sep.separator,
        });
        i = sep.nextIndex;
      }
    }
  }

  // 2. Main block scanner
  while (i < lines.length) {
    const line = lines[i];

    // Standalone fenced code block
    const openFence = matchOpenFence(line);
    if (openFence) {
      let j = i + 1;
      while (j < lines.length && !isCloseFence(lines[j], openFence.char, openFence.len)) {
        j += 1;
      }
      const endIdx = j < lines.length ? j : lines.length - 1;
      const sep = consumeSeparatorAfter(lines, endIdx + 1);
      blocks.push({
        content: lines.slice(i, endIdx + 1).join("\n"),
        forcedType: "code_block",
        separator: sep.separator,
      });
      i = sep.nextIndex;
      continue;
    }

    // Balanced Pandoc fenced div (::: info ... :::)
    if (matchPandocDivOpen(line)) {
      const closeIdx = findMatchingPandocDivClose(lines, i);
      if (closeIdx !== -1) {
        const sep = consumeSeparatorAfter(lines, closeIdx + 1);
        blocks.push({
          content: lines.slice(i, closeIdx + 1).join("\n"),
          forcedType: null,
          separator: sep.separator,
        });
        i = sep.nextIndex;
        continue;
      }
    }

    // Standard prose / heading / list / table / blockquote block until blank line or structural block start
    const current = [];
    while (i < lines.length) {
      const l = lines[i];
      if (isBlankLine(l)) break;
      if (current.length > 0) {
        if (matchOpenFence(l)) break;
        if (matchPandocDivOpen(l) && findMatchingPandocDivClose(lines, i) !== -1) break;
      }
      current.push(l);
      i += 1;
    }

    const sep = consumeSeparatorAfter(lines, i);
    blocks.push({
      content: current.join("\n"),
      forcedType: null,
      separator: sep.separator,
    });
    i = sep.nextIndex;
  }

  return blocks;
};

/**
 * Strip fenced code blocks and Pandoc div fences solely for checking whether a block
 * contains any translatable human-language text.
 */
const stripStructuralDelimiters = (text) => {
  const lines = text.split("\n");
  const kept = [];
  let inFence = false;
  let fenceChar = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (inFence) {
      if (isCloseFence(line, fenceChar, fenceLen)) {
        inFence = false;
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const fm = matchOpenFence(line);
    if (fm) {
      inFence = true;
      fenceChar = fm.char;
      fenceLen = fm.len;
      continue;
    }
    if (/^\s*:{3,}[^\n]*$/.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n").trim();
};

/**
 * Classify a single markdown block into a segment type.
 */
export const classifyMarkdownBlock = (content, forcedType = null) => {
  if (forcedType) return forcedType;

  const trimmed = content.trim();
  if (!trimmed) return "directive";

  const cleaned = stripTypstIndexMarkers(trimmed);
  if (!cleaned) return "directive";

  // Fenced code blocks (must open with a valid CommonMark fence and span multiple lines)
  const firstNl = cleaned.indexOf("\n");
  if (firstNl !== -1 && matchOpenFence(cleaned.slice(0, firstNl))) {
    return "code_block";
  }

  // Headings (# .. ######)
  if (/^#{1,6}(\s|$)/.test(cleaned)) {
    return "heading";
  }

  // Standalone image block (every non-empty line is a markdown image)
  const nonEmptyLines = cleaned.split("\n").map((l) => l.trim()).filter(Boolean);
  if (nonEmptyLines.length > 0 && nonEmptyLines.every((l) => /^!\[/.test(l))) {
    return "image";
  }

  // Standalone horizontal rule or single-line Pandoc div marker
  if (/^([-*_])\1{2,}$/.test(cleaned)) {
    return "directive";
  }
  if (/^:{3,}[^\n]*$/.test(cleaned)) {
    return "directive";
  }

  // Balanced Pandoc fenced div containing only directives/code blocks (no prose)
  if (matchPandocDivOpen(cleaned.split("\n")[0])) {
    const inner = stripTypstIndexMarkers(stripStructuralDelimiters(cleaned));
    const withoutRawTypst = inner.replace(/`[^`]*`\{=typst\}/g, "").replace(/\{=typst\}/g, "").trim();
    if (!withoutRawTypst || !/\p{L}{2,}/u.test(withoutRawTypst)) {
      return "directive";
    }
    return "paragraph";
  }

  // Pure inline Typst raw directive without human prose (script-agnostic Unicode check)
  if (cleaned.includes("{=typst}")) {
    const withoutRawTypst = cleaned
      .replace(/`[^`]*`\{=typst\}/g, "")
      .replace(/\{=typst\}/g, "")
      .trim();
    if (!withoutRawTypst || !/\p{L}{2,}/u.test(withoutRawTypst)) {
      return "directive";
    }
  }

  return "paragraph";
};

/**
 * Segment a Markdown / text file into ordered jobs with ±1 sliding context windows.
 */
export const segmentMarkdown = (rawContent) => {
  const blocks = splitMarkdownBlocks(rawContent);
  const rawSegments = blocks.map(({ content, forcedType, separator }, index) => {
    const type = classifyMarkdownBlock(content, forcedType);
    const passthrough = NON_TRANSLATABLE_MARKDOWN_TYPES.has(type) || content.trim().length === 0;
    return {
      index,
      type,
      content,
      separator,
      passthrough,
    };
  });

  return rawSegments.map((seg, idx) => ({
    ...seg,
    precedingContext: rawSegments[idx - 1]?.content ?? null,
    followingContext: rawSegments[idx + 1]?.content ?? null,
  }));
};

/**
 * Reassemble translated segments back into a single Markdown/text document.
 * Uses exact per-segment `separator` when present (preserving trailing newlines,
 * multiple blank lines, and adjacent-block spacing), falling back to "\n\n" when omitted.
 */
export const reassembleMarkdown = (orderedTranslatedSegments, { eol = "\n" } = {}) => {
  if (!Array.isArray(orderedTranslatedSegments) || orderedTranslatedSegments.length === 0) {
    return "";
  }
  const hasSeparators = orderedTranslatedSegments.some(
    (s) => typeof s.separator === "string"
  );
  const joined = hasSeparators
    ? orderedTranslatedSegments
        .map((s) => `${s.translated_content}${s.separator ?? ""}`)
        .join("")
    : orderedTranslatedSegments.map((s) => s.translated_content).join("\n\n");

  return eol === "\r\n" ? joined.replace(/\r?\n/g, "\r\n") : joined;
};
