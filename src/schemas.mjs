import { isPlainObject } from "./fs-utils.mjs";

const fail = (errors) => ({ ok: false, errors });
const pass = () => ({ ok: true, errors: [] });

export const validateMarkdownSummary = (data) => {
  const errors = [];
  if (!isPlainObject(data)) return fail(["summary must be a JSON object"]);

  if (typeof data.title !== "string" || data.title.trim().length === 0) {
    errors.push("title must be a non-empty string");
  }
  if (
    typeof data.source_filename !== "string" ||
    data.source_filename.trim().length === 0
  ) {
    // Also accept chapter_filename for compatibility with job-kits artifacts
    if (
      typeof data.chapter_filename !== "string" ||
      data.chapter_filename.trim().length === 0
    ) {
      errors.push("source_filename (or chapter_filename) must be a non-empty string");
    }
  }
  if (
    !Array.isArray(data.main_themes) ||
    data.main_themes.length < 1 ||
    data.main_themes.length > 10 ||
    !data.main_themes.every((t) => typeof t === "string" && t.trim().length > 0)
  ) {
    errors.push("main_themes must be an array of 1-10 non-empty strings");
  }
  if (
    !Array.isArray(data.key_points) ||
    data.key_points.length < 1 ||
    !data.key_points.every((k) => typeof k === "string" && k.trim().length > 0)
  ) {
    errors.push("key_points must be a non-empty array of strings");
  }
  if (
    !Array.isArray(data.section_summaries) ||
    !data.section_summaries.every(
      (s) =>
        isPlainObject(s) &&
        typeof s.section === "string" &&
        s.section.trim().length > 0 &&
        typeof s.summary === "string" &&
        s.summary.trim().length > 0
    )
  ) {
    errors.push(
      "section_summaries must be an array of { section, summary } objects with non-empty strings"
    );
  }
  if (
    typeof data.overall_summary !== "string" ||
    data.overall_summary.trim().length < 40
  ) {
    errors.push("overall_summary must be a string of at least 40 characters");
  }

  return errors.length ? fail(errors) : pass();
};

export const validateJsonAnalysis = (data) => {
  const errors = [];
  if (!isPlainObject(data)) return fail(["analysis must be a JSON object"]);

  if (typeof data.domain !== "string" || data.domain.trim().length === 0) {
    errors.push("domain must be a non-empty string");
  }
  if (
    !Array.isArray(data.main_themes) ||
    data.main_themes.length < 2 ||
    data.main_themes.length > 8 ||
    !data.main_themes.every((t) => typeof t === "string" && t.trim().length > 0)
  ) {
    errors.push("main_themes must be an array of 2-8 non-empty strings");
  }
  if (
    !Array.isArray(data.key_concepts) ||
    data.key_concepts.length < 1 ||
    !data.key_concepts.every((c) => typeof c === "string" && c.trim().length > 0)
  ) {
    errors.push("key_concepts must be a non-empty array of strings");
  }
  if (
    typeof data.overall_summary !== "string" ||
    data.overall_summary.trim().length < 40
  ) {
    errors.push("overall_summary must be a string of at least 40 characters");
  }

  return errors.length ? fail(errors) : pass();
};

export const validateExperts = (data, expectedLanguageCodes = null) => {
  const errors = [];
  if (!isPlainObject(data)) {
    return fail(["experts.json must be an object keyed by language_code"]);
  }

  const codes = Object.keys(data);
  if (codes.length === 0) {
    return fail(["experts.json must contain at least one language entry"]);
  }

  if (Array.isArray(expectedLanguageCodes)) {
    for (const code of expectedLanguageCodes) {
      if (!Object.prototype.hasOwnProperty.call(data, code)) {
        errors.push(`missing regional experts entry for language_code '${code}'`);
      }
    }
  }

  for (const code of codes) {
    const entry = data[code];
    if (!isPlainObject(entry)) {
      errors.push(`experts['${code}'] must be an object`);
      continue;
    }
    if (typeof entry.language !== "string" || entry.language.trim().length === 0) {
      errors.push(`experts['${code}'].language must be a non-empty string`);
    }
    if (!Array.isArray(entry.experts) || entry.experts.length !== 3) {
      errors.push(
        `experts['${code}'].experts must be an array of exactly 3 real experts (got ${
          Array.isArray(entry.experts) ? entry.experts.length : typeof entry.experts
        })`
      );
      continue;
    }
    entry.experts.forEach((expert, idx) => {
      if (!isPlainObject(expert)) {
        errors.push(`experts['${code}'].experts[${idx}] must be an object`);
        return;
      }
      if (typeof expert.name !== "string" || expert.name.trim().length === 0) {
        errors.push(`experts['${code}'].experts[${idx}].name must be a non-empty string`);
      }
      if (typeof expert.known_for !== "string" || expert.known_for.trim().length < 10) {
        errors.push(
          `experts['${code}'].experts[${idx}].known_for must be at least 10 characters`
        );
      }
      if (typeof expert.region !== "string" || expert.region.trim().length === 0) {
        errors.push(
          `experts['${code}'].experts[${idx}].region must be a non-empty string`
        );
      }
      if (typeof expert.evidence !== "string" || expert.evidence.trim().length < 10) {
        errors.push(
          `experts['${code}'].experts[${idx}].evidence must be at least 10 characters (concrete public anchor such as a named book, org/role, project, or URL)`
        );
      }
    });
  }

  return errors.length ? fail(errors) : pass();
};

export const validateGlossary = (data, expectedLanguageCodes = null) => {
  const errors = [];
  if (!isPlainObject(data)) {
    return fail(["glossary.json must be a JSON object"]);
  }
  if (!Array.isArray(data.terms)) {
    return fail(["glossary.json must have a 'terms' array"]);
  }

  data.terms.forEach((entry, idx) => {
    if (!isPlainObject(entry)) {
      errors.push(`terms[${idx}] must be an object`);
      return;
    }
    if (typeof entry.source_term !== "string" || entry.source_term.trim().length === 0) {
      errors.push(`terms[${idx}].source_term must be a non-empty string`);
    }
    if (!isPlainObject(entry.translations)) {
      errors.push(`terms[${idx}].translations must be an object keyed by language_code`);
      return;
    }
    if (Array.isArray(expectedLanguageCodes)) {
      for (const code of expectedLanguageCodes) {
        if (
          typeof entry.translations[code] !== "string" ||
          entry.translations[code].trim().length === 0
        ) {
          errors.push(
            `terms[${idx}].translations['${code}'] must be a non-empty string`
          );
        }
      }
    }
  });

  return errors.length ? fail(errors) : pass();
};

export const validateConfig = (config) => {
  const errors = [];
  if (!isPlainObject(config)) return fail(["config must be an object"]);
  if (!["markdown", "json"].includes(config.mode)) {
    errors.push("mode must be 'markdown' or 'json'");
  }
  if (typeof config.source_filename !== "string" || !config.source_filename) {
    errors.push("source_filename is required");
  }
  if (
    !Array.isArray(config.to_languages) ||
    config.to_languages.length === 0 ||
    !config.to_languages.every(
      (l) =>
        isPlainObject(l) &&
        typeof l.language_code === "string" &&
        l.language_code.trim().length > 0 &&
        typeof l.language_name === "string" &&
        l.language_name.trim().length > 0
    )
  ) {
    errors.push(
      "to_languages must be a non-empty array of { language_code, language_name }"
    );
  }
  return errors.length ? fail(errors) : pass();
};
