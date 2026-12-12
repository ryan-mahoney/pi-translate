export const MODES = ["markdown", "json"];

export const STEPS_BY_MODE = {
  markdown: ["analyze", "experts", "glossary", "prepare", "translate", "assemble"],
  json: ["analyze", "experts", "glossary", "prepare", "translate", "assemble"],
};

export const DETERMINISTIC_STEPS = new Set(["prepare", "assemble"]);
export const OPTIONAL_STEPS = new Set(["glossary"]);

export const DEFAULT_CONCURRENCY = {
  markdown: 15,
  json: 10,
};

export const DEFAULT_MAX_RETRIES = 5;
export const DEFAULT_MAX_CHUNK_BYTES = 8000;
export const GATE_MAX_CONSECUTIVE_FAILURES = 3;

export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;

export const NON_TRANSLATABLE_MARKDOWN_TYPES = new Set([
  "frontmatter",
  "code_block",
  "image",
  "directive",
]);

export const NON_TRANSLATABLE_JSON_TYPES = new Set([
  "number",
  "boolean",
  "null",
]);
