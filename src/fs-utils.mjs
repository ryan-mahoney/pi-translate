import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export const pathExists = async (targetPath) => {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
};

export const fileExists = async (targetPath) => {
  try {
    return (await stat(targetPath)).isFile();
  } catch {
    return false;
  }
};

export const dirExists = async (targetPath) => {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
};

export const writeFileAtomic = async (filePath, data) => {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${base}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
  let written = false;
  try {
    await writeFile(tmpPath, data);
    written = true;
    await rename(tmpPath, filePath);
  } catch (err) {
    if (written) {
      await unlink(tmpPath).catch(() => {});
    }
    throw err;
  }
};

export const readJsonFile = async (filePath) => {
  const text = await readFile(filePath, "utf8");
  return JSON.parse(text);
};

export const writeJsonAtomic = async (filePath, value) => {
  await writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
};

export const isPlainObject = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const stripThinkingTags = (str) =>
  str.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, "");

/**
 * Scan for the first syntactically balanced JSON object or array outside string literals.
 */
const extractBalancedJson = (str) => {
  const start = str.search(/[{\[]/);
  if (start === -1) return null;

  const stack = [];
  let inString = false;
  let escaped = false;

  for (let i = start; i < str.length; i += 1) {
    const ch = str[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      stack.push(ch === "{" ? "}" : "]");
    } else if (ch === "}" || ch === "]") {
      if (stack.length === 0 || stack[stack.length - 1] !== ch) {
        return null;
      }
      stack.pop();
      if (stack.length === 0) {
        return str.slice(start, i + 1);
      }
    }
  }
  return null;
};

/**
 * Strip thinking wrappers and outer markdown code fences (```json ... ```) that
 * thinking/chat models may wrap JSON in, without corrupting triple backticks inside
 * JSON string values.
 */
export const extractJSON = (raw) => {
  const base = typeof raw === "string" ? raw : JSON.stringify(raw);
  const trimmed = stripThinkingTags(base).trim();
  if (!trimmed) return trimmed;

  // Fast path: already valid JSON (never touch embedded triple backticks inside strings!)
  try {
    JSON.parse(trimmed);
    return trimmed;
  } catch {
    // Fall through to fence/balanced extraction
  }

  // Anchored outer code fence (greedy inner match preserves embedded ``` inside JSON strings)
  const anchoredFence = trimmed.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n[ \t]*```$/);
  if (anchoredFence) {
    return anchoredFence[1].trim();
  }

  // Fenced block surrounded by prose commentary
  const anyFence = trimmed.match(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/);
  if (anyFence) {
    return anyFence[1].trim();
  }

  // Fallback: extract balanced {...} or [...] from prose-wrapped output
  const balanced = extractBalancedJson(trimmed);
  if (balanced) return balanced.trim();

  return trimmed;
};

/**
 * Detect odd runs of >=3 backslashes before a double quote (e.g. \\\", \\\\\")
 * without false-positiving on valid even runs ending a string (e.g. "C:\\\\").
 */
export const hasOverEscaping = (jsonString) =>
  /(^|[^\\])(?:\\\\)+\\"/.test(String(jsonString ?? ""));

/**
 * Fix common LLM JSON over-escaping patterns (odd runs >= 3 backslashes before ", e.g. \\\" -> \")
 * while preserving valid even backslash runs before closing quotes (e.g. "C:\\" and "C:\\\\").
 */
export const sanitizeEscaping = (jsonString) =>
  String(jsonString ?? "").replace(/(\\+)"/g, (match, slashes) =>
    slashes.length >= 3 && slashes.length % 2 === 1 ? '\\"' : match
  );

export const parseModelJSON = (raw, { sanitize = false } = {}) => {
  const extracted = extractJSON(raw);
  const candidate = sanitize ? sanitizeEscaping(extracted) : extracted;
  try {
    return JSON.parse(candidate);
  } catch (firstErr) {
    if (sanitize) {
      // Repair double-escaped interior quotes (\\" not followed by JSON punctuation)
      const repaired = candidate.replace(/\\\\"(?!\s*[,}\]:]|\s*$)/g, '\\"');
      if (repaired !== candidate) {
        try {
          return JSON.parse(repaired);
        } catch {
          // Fall through
        }
      }
    }
    const balanced = extractBalancedJson(candidate);
    if (balanced && balanced !== candidate) {
      try {
        return JSON.parse(sanitize ? sanitizeEscaping(balanced) : balanced);
      } catch {
        // Fall through to throw original error
      }
    }
    throw firstErr;
  }
};

export const slugify = (input) =>
  String(input)
    .toLowerCase()
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "translation";

export const detectModeFromFilename = (filePath) => {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".json") return "json";
  return "markdown";
};

export const buildOutputFilename = (sourceFilename, languageCode) => {
  const ext = path.extname(sourceFilename);
  if (!ext) return `${sourceFilename}-${languageCode}`;
  const stem = sourceFilename.slice(0, -ext.length);
  return `${stem}-${languageCode}${ext}`;
};

export const nowIso = () => process.env.PI_TRANSLATE_NOW || new Date().toISOString();
