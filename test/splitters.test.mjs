import test from "node:test";
import assert from "node:assert/strict";
import {
  reassembleMarkdown,
  segmentMarkdown,
  splitMarkdownBlocks,
} from "../src/splitters/markdown.mjs";
import {
  compareJsonStructure,
  decomposeJson,
  reassembleJson,
} from "../src/splitters/json.mjs";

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

  // Lossless round-trip
  const reconstructed = reassembleMarkdown(
    segments.map((s) => ({ translated_content: s.content }))
  );
  assert.equal(reconstructed, doc);
});

test("markdown splitter classifies Pandoc/Typst standalone markers without stripping inline markers", () => {
  const doc = [
    "`#index[Software Engineering]`{=typst}",
    "",
    "Engineers often face imposter syndrome`#index[Imposter syndrome]`{=typst} early on.",
    "",
    "```{=typst}",
    "#parbreak()",
    "```",
  ].join("\n");

  const blocks = splitMarkdownBlocks(doc);
  assert.equal(blocks.length, 3);

  const segments = segmentMarkdown(doc);
  assert.equal(segments[0].type, "directive");
  assert.equal(segments[0].passthrough, true);
  assert.equal(segments[1].type, "paragraph");
  assert.equal(segments[1].passthrough, false);
  assert.ok(segments[1].content.includes("`#index[Imposter syndrome]`{=typst}"));
  assert.equal(segments[2].type, "code_block");
  assert.equal(segments[2].passthrough, true);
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

test("JSON smart chunking supports root arrays", () => {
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
