import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  detectLineEnding,
  reassembleMarkdown,
  segmentMarkdown,
  splitMarkdownBlocks,
} from "../src/splitters/markdown.mjs";
import {
  compareJsonStructure,
  decomposeJson,
  reassembleJson,
} from "../src/splitters/json.mjs";
import {
  extractJSON,
  hasOverEscaping,
  parseModelJSON,
  sanitizeEscaping,
} from "../src/fs-utils.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("markdown splitter keeps YAML frontmatter and fenced code blocks with blank lines intact", () => {
  const doc = [
    "---",
    "title: Test",
    "---",
    "",
    "# Heading One",
    "",
    "First paragraph with `inline` code and a footnote[^1].",
    "",
    "```js",
    "function a() {",
    "  const x = 1;",
    "",
    "  return x + 1;",
    "}",
    "```",
    "",
    "![Diagram](img/flow.png)",
    "",
    "Second paragraph after image.",
  ].join("\n");

  const segments = segmentMarkdown(doc);
  assert.deepEqual(
    segments.map((s) => s.type),
    ["frontmatter", "heading", "paragraph", "code_block", "image", "paragraph"]
  );
  assert.deepEqual(
    segments.map((s) => s.passthrough),
    [true, false, false, true, true, false]
  );

  // Sliding ±1 context window
  assert.equal(segments[0].precedingContext, null);
  assert.equal(segments[1].precedingContext, segments[0].content);
  assert.equal(segments[1].followingContext, segments[2].content);
  assert.equal(segments[segments.length - 1].followingContext, null);

  // Lossless round-trip (both legacy join("\n\n") and separator-aware)
  assert.equal(
    reassembleMarkdown(segments.map((s) => ({ translated_content: s.content }))),
    doc
  );
  assert.equal(
    reassembleMarkdown(
      segments.map((s) => ({ translated_content: s.content, separator: s.separator }))
    ),
    doc
  );
});

test("markdown splitter preserves trailing newlines, multiple blank lines, CRLF, and adjacent frontmatter", () => {
  const cases = [
    "# Title\n\nParagraph one.\n",
    "# Title\n\nParagraph one.\n\n",
    "Para A\n\n\nPara B\n",
    "Para A\n   \nPara B\n",
    "---\ntitle: Adjacent\n---\n# Heading Immediately After\n",
    "\n\n# Leading Blank Lines\n\nBody.\n",
    "   \n\n  \n",
    "",
  ];

  for (const input of cases) {
    const segments = segmentMarkdown(input);
    const rebuilt = reassembleMarkdown(
      segments.map((s) => ({ translated_content: s.content, separator: s.separator }))
    );
    assert.equal(rebuilt, input, `Failed lossless round-trip for ${JSON.stringify(input)}`);
  }

  // Multiple blank lines should not insert empty directive blocks that break ±1 context
  const multiBlank = segmentMarkdown("Alpha paragraph.\n\n\nBeta paragraph.\n");
  assert.equal(multiBlank.length, 2);
  assert.equal(multiBlank[0].followingContext, "Beta paragraph.");
  assert.equal(multiBlank[1].precedingContext, "Alpha paragraph.");

  // CRLF round-trip fidelity
  const crlf = "---\r\ntitle: CRLF\r\n---\r\n\r\n# Hello\r\n\r\nBody line.\r\n";
  assert.equal(detectLineEnding(crlf), "\r\n");
  const crlfSegs = segmentMarkdown(crlf);
  const rebuiltCrlf = reassembleMarkdown(
    crlfSegs.map((s) => ({ translated_content: s.content, separator: s.separator })),
    { eol: detectLineEnding(crlf) }
  );
  assert.equal(rebuiltCrlf, crlf);
});

test("markdown splitter handles inline triple backticks, nested fences, adjacent fences, and leading HR", () => {
  // Inline triple backticks at start of line MUST NOT open a code fence
  const inlineTriple = "```foo``` is an inline code span.\n\nSecond paragraph.\n";
  const inlineSegs = segmentMarkdown(inlineTriple);
  assert.deepEqual(
    inlineSegs.map((s) => s.type),
    ["paragraph", "paragraph"]
  );
  assert.deepEqual(
    inlineSegs.map((s) => s.passthrough),
    [false, false]
  );

  // Nested 4-backtick fence containing 3-backtick fence + blank line
  const nestedFence = [
    "````markdown",
    "```js",
    "const x = 1;",
    "",
    "```",
    "````",
    "",
    "After nested fence.",
    "",
  ].join("\n");
  const nestedSegs = segmentMarkdown(nestedFence);
  assert.deepEqual(
    nestedSegs.map((s) => s.type),
    ["code_block", "paragraph"]
  );
  assert.equal(nestedSegs[0].passthrough, true);
  assert.equal(
    reassembleMarkdown(
      nestedSegs.map((s) => ({ translated_content: s.content, separator: s.separator }))
    ),
    nestedFence
  );

  // Fence immediately after text without blank line splits code_block cleanly as passthrough
  const adjacentFence = "Example:\n```js\nconst y = 2;\n```\n";
  const adjSegs = segmentMarkdown(adjacentFence);
  assert.deepEqual(
    adjSegs.map((s) => s.type),
    ["paragraph", "code_block"]
  );
  assert.equal(adjSegs[1].passthrough, true);
  assert.equal(
    reassembleMarkdown(
      adjSegs.map((s) => ({ translated_content: s.content, separator: s.separator }))
    ),
    adjacentFence
  );

  // Leading horizontal rule is NOT misclassified as YAML frontmatter
  const leadingHr = "---\n\nA regular paragraph.\n\n---\n";
  const hrSegs = segmentMarkdown(leadingHr);
  assert.equal(hrSegs[0].type, "directive");
  assert.equal(hrSegs[1].type, "paragraph");
  assert.equal(hrSegs[2].type, "directive");
});

test("markdown splitter handles Pandoc callouts with blank lines, Typst directives, and non-Latin prose", () => {
  const doc = [
    "`#index[Software Engineering]`{=typst}",
    "",
    "Engineers often face imposter syndrome`#index[Imposter syndrome]`{=typst} early on.",
    "",
    "日本語のテキスト`#index[ソフトウェア]`{=typst}です。",
    "",
    "::: info",
    "",
    "```{=typst}",
    "#parbreak()",
    "```",
    "",
    "_Output_ is activity.",
    "",
    "_Impact_ is actual change.",
    ":::",
    "",
    "::: {.pagebreak}",
    "```{=typst}",
    "#pagebreak()",
    "```",
    ":::",
    "",
    "```{=typst}",
    "#parbreak()",
    "```",
    "",
  ].join("\n");

  const segments = segmentMarkdown(doc);
  assert.equal(segments[0].type, "directive");
  assert.equal(segments[0].passthrough, true);
  assert.equal(segments[1].type, "paragraph");
  assert.equal(segments[1].passthrough, false);
  assert.ok(segments[1].content.includes("`#index[Imposter syndrome]`{=typst}"));
  // Non-Latin prose with {=typst} must be translatable
  assert.equal(segments[2].type, "paragraph");
  assert.equal(segments[2].passthrough, false);
  // Balanced Pandoc callout with blank lines & inner code block stays as one translatable block
  assert.equal(segments[3].type, "paragraph");
  assert.equal(segments[3].passthrough, false);
  assert.ok(segments[3].content.startsWith("::: info"));
  assert.ok(segments[3].content.endsWith(":::"));
  // Pure directive Pandoc div with no prose is passthrough
  assert.equal(segments[4].type, "directive");
  assert.equal(segments[4].passthrough, true);
  // Raw Typst code block is passthrough
  assert.equal(segments[5].type, "code_block");
  assert.equal(segments[5].passthrough, true);

  assert.equal(
    reassembleMarkdown(
      segments.map((s) => ({ translated_content: s.content, separator: s.separator }))
    ),
    doc
  );

  // Unclosed Pandoc div must NOT swallow the rest of the file
  const unclosed = "::: orphan\n\nFollowing paragraph.\n";
  const unclosedSegs = segmentMarkdown(unclosed);
  assert.equal(unclosedSegs.length, 2);
  assert.equal(unclosedSegs[0].type, "directive");
  assert.equal(unclosedSegs[1].type, "paragraph");
});

test("markdown splitter round-trips all repository Markdown/MDX examples losslessly", async () => {
  for (const rel of [
    "examples/sample-article.md",
    "examples/book-chapter-pandoc.md",
    "examples/getting-started.mdx",
  ]) {
    const full = await readFile(path.join(REPO_ROOT, rel), "utf8");
    const segs = segmentMarkdown(full);
    const rebuilt = reassembleMarkdown(
      segs.map((s) => ({ translated_content: s.content, separator: s.separator })),
      { eol: detectLineEnding(full) }
    );
    assert.equal(rebuilt, full, `Round-trip mismatch on ${rel}`);
  }
});

test("JSON splitter handles top-level keys and marks non-translatable subtrees as passthrough", () => {
  const source = {
    version: 3,
    active: true,
    legacy: null,
    metrics: { retries: 5, enabled: false },
    hero: { title: "Hello world", count: 2 },
    tags: ["alpha", "beta"],
  };

  const { rootType, jobs } = decomposeJson(source, { maxChunkBytes: 8000 });
  assert.equal(rootType, "object");
  assert.equal(jobs.length, 6);

  const byKey = Object.fromEntries(jobs.map((j) => [j.keyName, j]));
  assert.equal(byKey.version.passthrough, true);
  assert.equal(byKey.active.passthrough, true);
  assert.equal(byKey.legacy.passthrough, true);
  assert.equal(byKey.metrics.passthrough, true);
  assert.equal(byKey.hero.passthrough, false);
  assert.equal(byKey.tags.passthrough, false);

  const rows = jobs.map((j) => ({
    path_json: JSON.stringify(j.pathSpec),
    translated_value: j.valueContent,
  }));
  assert.deepEqual(reassembleJson(rows, rootType), source);
});

test("JSON smart chunking subdivides oversized nested objects and arrays and reassembles losslessly", () => {
  const source = {
    small: "short text",
    hugeSection: {
      intro: "A".repeat(120),
      body: "B".repeat(120),
      outro: "C".repeat(120),
    },
    bigArray: Array.from({ length: 12 }, (_, i) => ({
      id: i,
      label: `Item number ${i} with descriptive text payload`,
    })),
    mixedArray: [
      { id: 0, text: "tiny" },
      {
        id: 1,
        hugeChildA: "X".repeat(140),
        hugeChildB: "Y".repeat(140),
      },
      { id: 2, text: "tiny tail" },
    ],
  };

  const { rootType, jobs } = decomposeJson(source, { maxChunkBytes: 200 });
  assert.equal(rootType, "object");
  assert.ok(jobs.length > 8, `Expected subdivided jobs > 8, got ${jobs.length}`);
  assert.ok(jobs.some((j) => j.pathSpec.kind === "array-slice"));
  assert.ok(jobs.some((j) => j.pathSpec.path.join(".") === "hugeSection.intro"));
  assert.ok(jobs.some((j) => j.pathSpec.path.join(".") === "mixedArray.1.hugeChildA"));

  const rows = jobs.map((j) => ({
    path_json: JSON.stringify(j.pathSpec),
    translated_value: j.valueContent,
  }));
  const rebuilt = reassembleJson(rows, rootType);
  assert.deepEqual(rebuilt, source);
});

test("JSON smart chunking handles nested arrays, single-key huge wrappers, special keys, prototype safety, and maxChunkBytes=0", () => {
  // 1. Nested 2D/3D arrays & arrays of single-key oversized objects MUST remain Arrays (not Objects!)
  const nested = {
    matrix: [
      ["A".repeat(110), "B".repeat(110)],
      ["C".repeat(110), "D".repeat(110)],
    ],
    items: [
      { onlyKey: "X".repeat(150) },
      { onlyKey: "Y".repeat(150) },
    ],
    singleElemArray: [
      {
        partA: "P".repeat(120),
        partB: "Q".repeat(120),
      },
    ],
    singleKeyWrapper: {
      innerWrapper: {
        first: "F".repeat(120),
        second: "S".repeat(120),
      },
    },
    emptyObj: {},
    emptyArr: [],
    "dotted.key": "Value with dot key",
    'quoted"key': { "nested[0]": "Bracketed key", "": "Empty string key" },
  };

  const { rootType, jobs } = decomposeJson(nested, { maxChunkBytes: 120 });
  // Single-key wrapper and single-element array MUST have been subdivided
  assert.ok(jobs.some((j) => j.pathSpec.path.join(".") === "singleKeyWrapper.innerWrapper.first"));
  assert.ok(jobs.some((j) => j.pathSpec.path.join(".") === "singleElemArray.0.partA"));

  const rows = jobs.map((j) => ({
    path_json: JSON.stringify(j.pathSpec),
    translated_value: j.valueContent,
  }));
  const rebuilt = reassembleJson(rows, rootType);
  assert.equal(Array.isArray(rebuilt.matrix), true);
  assert.equal(Array.isArray(rebuilt.matrix[0]), true);
  assert.equal(Array.isArray(rebuilt.items), true);
  assert.equal(Array.isArray(rebuilt.singleElemArray), true);
  assert.deepEqual(rebuilt, nested);

  // 2. maxChunkBytes = 0 -> strict top-level key mode (exact 1 job per top-level key)
  const topOnly = decomposeJson(nested, { maxChunkBytes: 0 });
  assert.equal(topOnly.jobs.length, Object.keys(nested).length);
  const topRebuilt = reassembleJson(
    topOnly.jobs.map((j) => ({
      path_json: JSON.stringify(j.pathSpec),
      translated_value: j.valueContent,
    })),
    topOnly.rootType
  );
  assert.deepEqual(topRebuilt, nested);

  // 3. Prototype-safety: __proto__, constructor, toString, hasOwnProperty
  const protoJson = JSON.parse(
    '{"__proto__":{"label":"proto text"},"constructor":{"label":"ctor text"},"toString":{"label":"toString text"},"hasOwnProperty":"own"}'
  );
  const protoDecomp = decomposeJson(protoJson, { maxChunkBytes: 30 });
  const protoRebuilt = reassembleJson(
    protoDecomp.jobs.map((j) => ({
      path_json: JSON.stringify(j.pathSpec),
      translated_value: j.valueContent,
    })),
    protoDecomp.rootType
  );
  assert.equal(Object.label, undefined, "Global Object must never be mutated");
  assert.equal(({}).label, undefined, "Object.prototype must never be polluted");
  assert.equal(Object.prototype.hasOwnProperty.call(protoRebuilt, "__proto__"), true);
  assert.equal(Object.prototype.hasOwnProperty.call(protoRebuilt, "constructor"), true);
  assert.equal(Object.prototype.hasOwnProperty.call(protoRebuilt, "toString"), true);
  assert.equal(JSON.stringify(protoRebuilt), JSON.stringify(protoJson));

  // 4. Empty root containers & primitives
  for (const edge of [{}, [], "Standalone string", 42, null]) {
    const dec = decomposeJson(edge, { maxChunkBytes: 100 });
    const rec = reassembleJson(
      dec.jobs.map((j) => ({
        path_json: JSON.stringify(j.pathSpec),
        translated_value: j.valueContent,
      })),
      dec.rootType
    );
    assert.deepEqual(rec, edge);
  }
});

test("JSON smart chunking supports root arrays and app-locales.json example", async () => {
  const source = Array.from({ length: 10 }, (_, i) => ({
    id: i,
    title: `Entry ${i} title text for root array chunking`,
  }));

  const { rootType, jobs } = decomposeJson(source, { maxChunkBytes: 180 });
  assert.equal(rootType, "array");
  assert.ok(jobs.length >= 3);

  const rows = jobs.map((j) => ({
    path_json: JSON.stringify(j.pathSpec),
    translated_value: j.valueContent,
  }));
  assert.deepEqual(reassembleJson(rows, rootType), source);

  const appLocales = JSON.parse(
    await readFile(path.join(REPO_ROOT, "examples/app-locales.json"), "utf8")
  );
  for (const limit of [0, 300]) {
    const dec = decomposeJson(appLocales, { maxChunkBytes: limit });
    const rec = reassembleJson(
      dec.jobs.map((j) => ({
        path_json: JSON.stringify(j.pathSpec),
        translated_value: j.valueContent,
      })),
      dec.rootType
    );
    assert.deepEqual(rec, appLocales);
  }
});

test("compareJsonStructure detects key drift, primitive mutations, and array mismatches", () => {
  const src = { a: "hi", count: 3, nested: { ok: true, items: ["x", "y"] } };
  const good = { a: "hola", count: 3, nested: { ok: true, items: ["x_es", "y_es"] } };
  assert.deepEqual(compareJsonStructure(src, good), []);

  const badKey = { a_es: "hola", count: 3, nested: { ok: true, items: ["x", "y"] } };
  assert.ok(compareJsonStructure(src, badKey).some((f) => f.kind === "key-mismatch"));

  const badNum = { a: "hola", count: 4, nested: { ok: true, items: ["x", "y"] } };
  assert.ok(compareJsonStructure(src, badNum).some((f) => f.kind === "primitive-changed"));

  const badArr = { a: "hola", count: 3, nested: { ok: true, items: ["x"] } };
  assert.ok(compareJsonStructure(src, badArr).some((f) => f.kind === "array-length-mismatch"));
});

test("extractJSON, sanitizeEscaping, hasOverEscaping, and parseModelJSON handle tricky LLM outputs", () => {
  // Valid JSON containing embedded markdown code fences MUST NOT break extractJSON
  const embeddedFence = JSON.stringify({
    translated: "Example:\n```js\nconst x = 1;\n```",
    verified_language: "Spanish",
  });
  assert.deepEqual(parseModelJSON(embeddedFence), {
    translated: "Example:\n```js\nconst x = 1;\n```",
    verified_language: "Spanish",
  });

  // Outer fence wrapping JSON that ALSO contains inner code fences
  const doubleFenced = `<think>thinking...</think>\n\`\`\`json\n${embeddedFence}\n\`\`\``;
  assert.deepEqual(parseModelJSON(doubleFenced), {
    translated: "Example:\n```js\nconst x = 1;\n```",
    verified_language: "Spanish",
  });

  // Prose-wrapped JSON without fences
  const proseWrapped = `Here is your JSON:\n{"translated": "Hola", "verified_language": "Spanish"}\nHope this helps!`;
  assert.deepEqual(parseModelJSON(proseWrapped), {
    translated: "Hola",
    verified_language: "Spanish",
  });

  // sanitizeEscaping fixes odd over-escapes (3 & 5 backslashes) while preserving valid even runs (2 & 4 backslashes)
  const overEscaped = '{"translated": "He said \\\\\\"hello\\\\\\""}';
  assert.equal(hasOverEscaping(overEscaped), true);
  assert.deepEqual(parseModelJSON(overEscaped, { sanitize: true }), {
    translated: 'He said "hello"',
  });

  const validEvenBackslashes = '{"path1": "C:\\\\", "path2": "C:\\\\\\\\"}';
  assert.equal(hasOverEscaping(validEvenBackslashes), false);
  assert.equal(sanitizeEscaping(validEvenBackslashes), validEvenBackslashes);
  assert.deepEqual(JSON.parse(sanitizeEscaping(validEvenBackslashes)), {
    path1: "C:\\",
    path2: "C:\\\\",
  });

  // Double-escaped interior quotes repair on sanitize fallback
  const doubleEscapedInterior = '{"translated": "He said \\\\"hello\\\\""}';
  assert.deepEqual(parseModelJSON(doubleEscapedInterior, { sanitize: true }), {
    translated: 'He said "hello"',
  });
});
