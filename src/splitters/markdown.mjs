import { NON_TRANSLATABLE_MARKDOWN_TYPES } from "../constants.mjs";

/**
 * Strip inline Typst index markers solely for block classification (content itself stays intact).
 */
export const stripTypstIndexMarkers = (content) =>
  content.replace(/`#index\[[^\]]+\]`\{=typst\}/g, "").trim();

/**
 * Split a Markdown / prose document into ordered blocks separated by blank lines ("\n\n"),
 * keeping YAML frontmatter and fenced code blocks intact even when they contain internal blank lines.
 *
 * Guarantee: blocks.join("\n\n") === normalizedInput
 */
export const splitMarkdownBlocks = (rawContent) => {
  const normalized = rawContent.replace(/\r\n/g, "\n");
  if (normalized.length === 0) return [];

  const lines = normalized.split("\n");
  const blocks = [];
  let i = 0;

  // 1. Optional leading YAML frontmatter (--- ... ---)
  if (lines[0] === "---") {
    let closeIdx = -1;
    for (let j = 1; j < lines.length; j += 1) {
      if (lines[j] === "---" || lines[j] === "...") {
        closeIdx = j;
        break;
      }
    }
    if (closeIdx !== -1) {
      blocks.push({
        content: lines.slice(0, closeIdx + 1).join("\n"),
        forcedType: "frontmatter",
      });
      i = closeIdx + 1;
      // Consume one blank-line separator after frontmatter if present
      if (i < lines.length && lines[i] === "") {
        i += 1;
      }
    }
  }

  let current = [];
  let inFence = false;
  let fenceChar = null;
  let fenceLen = 0;

  const flush = () => {
    blocks.push({ content: current.join("\n"), forcedType: null });
    current = [];
  };

  for (; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(/^(\s*)(`{3,}|~{3,})/);

    if (!inFence) {
      if (line === "" && current.length > 0) {
        // Check if this blank line separates blocks
        flush();
        continue;
      }
      if (line === "" && current.length === 0) {
        // Extra blank line between blocks — preserve as an empty block so join("\n\n") round-trips
        blocks.push({ content: "", forcedType: "directive" });
        continue;
      }
      if (fenceMatch && current.length === 0) {
        inFence = true;
        fenceChar = fenceMatch[2][0];
        fenceLen = fenceMatch[2].length;
        current.push(line);
        continue;
      }
      if (fenceMatch && current.length > 0) {
        // Fence starting immediately after text without a blank line; stay in same block & track fence
        inFence = true;
        fenceChar = fenceMatch[2][0];
        fenceLen = fenceMatch[2].length;
        current.push(line);
        continue;
      }
      current.push(line);
    } else {
      current.push(line);
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }

  if (current.length > 0) {
    flush();
  }

  return blocks;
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

  // Fenced code blocks (including ```{=typst} raw blocks)
  if (/^(`{3,}|~{3,})/.test(cleaned)) {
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

  // Standalone horizontal rule or pure Pandoc/Typst directive without prose
  if (/^([-*_])\1{2,}$/.test(cleaned)) {
    return "directive";
  }
  if (cleaned.includes("{=typst}") && !/[a-zA-Z]{2,}\s+[a-zA-Z]{2,}/.test(cleaned.replace(/\{=typst\}/g, ""))) {
    return "directive";
  }
  if (/^:{3,}[^\n]*$/.test(cleaned)) {
    return "directive";
  }

  return "paragraph";
};

/**
 * Segment a Markdown / text file into ordered jobs with ±1 sliding context windows.
 */
export const segmentMarkdown = (rawContent) => {
  const blocks = splitMarkdownBlocks(rawContent);
  const rawSegments = blocks.map(({ content, forcedType }, index) => {
    const type = classifyMarkdownBlock(content, forcedType);
    const passthrough = NON_TRANSLATABLE_MARKDOWN_TYPES.has(type) || content.trim().length === 0;
    return {
      index,
      type,
      content,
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
 */
export const reassembleMarkdown = (orderedTranslatedSegments) =>
  orderedTranslatedSegments.map((s) => s.translated_content).join("\n\n");
