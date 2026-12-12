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

/**
 * Strip markdown code fences (```json ... ```) that thinking/chat models may wrap JSON in.
 */
export const extractJSON = (raw) => {
  const str = typeof raw === "string" ? raw : JSON.stringify(raw);
  const fenceMatch = str.match(/```(?:json)?\s*([\s\S]*?)```/);
  return fenceMatch ? fenceMatch[1].trim() : str.trim();
};

/**
 * Fix common LLM JSON over-escaping patterns like \\\" -> \"
 */
export const sanitizeEscaping = (jsonString) =>
  jsonString.replace(/\\\\\\"/g, '\\"');

export const parseModelJSON = (raw, { sanitize = false } = {}) => {
  const extracted = extractJSON(raw);
  const cleaned = sanitize ? sanitizeEscaping(extracted) : extracted;
  return JSON.parse(cleaned);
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
