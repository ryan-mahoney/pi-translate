import { DEFAULT_MAX_CHUNK_BYTES, NON_TRANSLATABLE_JSON_TYPES } from "../constants.mjs";

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

const setOwnProp = (container, key, value) => {
  if (Array.isArray(container) && typeof key === "number") {
    container[key] = value;
    return;
  }
  Object.defineProperty(container, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
};

export const classifyJsonType = (value) => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "object";
  return typeof value;
};

/**
 * Check whether a JSON value contains any non-empty string leaf worth translating.
 */
export const containsTranslatableString = (value) => {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some((item) => containsTranslatableString(item));
  if (value !== null && typeof value === "object") {
    return Object.values(value).some((v) => containsTranslatableString(v));
  }
  return false;
};

const byteSize = (value) => Buffer.byteLength(JSON.stringify(value), "utf8");

export const formatPathLabel = (segments, sliceRange = null) => {
  if (segments.length === 0 && !sliceRange) return "$";
  let label = "";
  for (const seg of segments) {
    if (typeof seg === "number") {
      label += `[${seg}]`;
    } else if (/^[a-zA-Z_$][a-zA-Z0-9_$-]*$/.test(seg)) {
      label += label ? `.${seg}` : seg;
    } else {
      label += `[${JSON.stringify(seg)}]`;
    }
  }
  if (sliceRange) {
    label += `[${sliceRange.start}..${sliceRange.end - 1}]`;
  }
  return label || "$";
};

/**
 * Decompose an arbitrary JSON value into ordered translation jobs.
 *
 * - Default behavior: one job per top-level key (exact parity with job-kits json-translation-1).
 * - Smart chunking: if an object or array exceeds `maxChunkBytes` (default 8000 bytes),
 *   recursively subdivides objects by key (including single-key oversized wrappers) and
 *   arrays by index slices (including single-element oversized containers) so every unit
 *   fits comfortably in LLM context while reassembling losslessly.
 * - Pass `maxChunkBytes: 0` (or `Infinity`) to disable subdivision and strictly keep top-level keys.
 */
export const decomposeJson = (jsonData, { maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES } = {}) => {
  const limit =
    maxChunkBytes === 0 || maxChunkBytes === null || maxChunkBytes === undefined
      ? Infinity
      : maxChunkBytes;

  const jobs = [];
  const rootType = classifyJsonType(jsonData);

  const pushJob = (pathSpec, value) => {
    const valueType = classifyJsonType(value);
    const passthrough =
      NON_TRANSLATABLE_JSON_TYPES.has(valueType) || !containsTranslatableString(value);
    jobs.push({
      jobIndex: jobs.length,
      keyName: formatPathLabel(
        pathSpec.path,
        pathSpec.kind === "array-slice" ? { start: pathSpec.start, end: pathSpec.end } : null
      ),
      pathSpec,
      valueContent: JSON.stringify(value),
      valueType,
      passthrough,
    });
  };

  const decomposeValue = (value, currentPath, isRoot = false) => {
    const valueType = classifyJsonType(value);

    // Non-translatable values or empty containers: emit directly as passthrough
    if (NON_TRANSLATABLE_JSON_TYPES.has(valueType) || !containsTranslatableString(value)) {
      pushJob({ kind: isRoot ? "root" : "value", path: currentPath }, value);
      return;
    }

    if (valueType === "object") {
      const keys = Object.keys(value);
      const shouldSplit = keys.length > 0 && (isRoot || byteSize(value) > limit);

      if (!shouldSplit) {
        pushJob({ kind: isRoot ? "root" : "value", path: currentPath }, value);
        return;
      }

      for (const key of keys) {
        decomposeValue(value[key], [...currentPath, key], false);
      }
      return;
    }

    if (valueType === "array") {
      if (byteSize(value) <= limit) {
        pushJob({ kind: isRoot ? "root" : "value", path: currentPath }, value);
        return;
      }

      // Single-element oversized container: descend directly into element 0
      if (value.length === 1) {
        const onlyType = classifyJsonType(value[0]);
        if (onlyType === "object" || onlyType === "array") {
          decomposeValue(value[0], [...currentPath, 0], false);
          return;
        }
        pushJob({ kind: isRoot ? "root" : "value", path: currentPath }, value);
        return;
      }

      // Partition array into contiguous slices that stay under `limit`,
      // recursively decomposing any individual element that itself exceeds `limit`.
      let sliceStart = 0;
      let sliceItems = [];
      let sliceBytes = 2; // "[]"

      const flushSlice = (endIdx) => {
        if (sliceItems.length === 0) return;
        pushJob(
          {
            kind: "array-slice",
            path: currentPath,
            start: sliceStart,
            end: endIdx,
          },
          sliceItems
        );
        sliceItems = [];
        sliceBytes = 2;
      };

      for (let i = 0; i < value.length; i += 1) {
        const elem = value[i];
        const elemBytes = byteSize(elem);
        const elemType = classifyJsonType(elem);

        if (elemBytes > limit && (elemType === "object" || elemType === "array")) {
          // Flush accumulated small elements first
          flushSlice(i);
          // Recursively decompose this oversized element at [...currentPath, i]
          decomposeValue(elem, [...currentPath, i], false);
          sliceStart = i + 1;
          continue;
        }

        const projected = sliceBytes + elemBytes + (sliceItems.length > 0 ? 1 : 0);
        if (sliceItems.length > 0 && projected > limit) {
          flushSlice(i);
          sliceStart = i;
        }

        sliceItems.push(elem);
        sliceBytes += elemBytes + (sliceItems.length > 1 ? 1 : 0);
      }

      flushSlice(value.length);
      return;
    }

    // String (or primitive at root)
    pushJob({ kind: isRoot ? "root" : "value", path: currentPath }, value);
  };

  decomposeValue(jsonData, [], true);

  return {
    rootType,
    jobs,
  };
};

const ensureContainerAt = (root, pathSegments, leafIsIndex = false) => {
  let cursor = root;
  for (let i = 0; i < pathSegments.length; i += 1) {
    const seg = pathSegments[i];
    const nextIsIndex =
      i + 1 < pathSegments.length
        ? typeof pathSegments[i + 1] === "number"
        : leafIsIndex;
    if (!hasOwn(cursor, seg)) {
      setOwnProp(cursor, seg, nextIsIndex ? [] : {});
    }
    cursor = cursor[seg];
  }
  return cursor;
};

/**
 * Losslessly and prototype-safely reassemble translated jobs back into the original JSON structure.
 *
 * @param {Array<{ path_json: string, translated_value: string }>} rows ordered by job_index
 * @param {"object" | "array" | "string" | "number" | "boolean" | "null"} rootType
 */
export const reassembleJson = (rows, rootType = "object") => {
  if (rows.length === 1) {
    const onlySpec = JSON.parse(rows[0].path_json);
    if (onlySpec.kind === "root") {
      return JSON.parse(rows[0].translated_value);
    }
  }

  let root = rootType === "array" ? [] : {};

  for (const row of rows) {
    const spec = JSON.parse(row.path_json);
    const parsedValue = JSON.parse(row.translated_value);

    if (spec.kind === "root") {
      root = parsedValue;
      continue;
    }

    if (spec.kind === "value") {
      const parentPath = spec.path.slice(0, -1);
      const leafKey = spec.path[spec.path.length - 1];
      const parent = ensureContainerAt(root, parentPath, typeof leafKey === "number");
      setOwnProp(parent, leafKey, parsedValue);
      continue;
    }

    if (spec.kind === "array-slice") {
      if (!Array.isArray(parsedValue)) {
        throw new Error(
          `Expected array for slice ${formatPathLabel(spec.path, spec)}, got ${typeof parsedValue}`
        );
      }
      const expectedLen = spec.end - spec.start;
      if (parsedValue.length !== expectedLen) {
        throw new Error(
          `Array slice length mismatch at ${formatPathLabel(spec.path, spec)}: expected ${expectedLen}, got ${parsedValue.length}`
        );
      }
      let targetArray;
      if (spec.path.length === 0) {
        targetArray = root;
      } else {
        const parentPath = spec.path.slice(0, -1);
        const arrayKey = spec.path[spec.path.length - 1];
        const parent = ensureContainerAt(root, parentPath, typeof arrayKey === "number");
        if (!hasOwn(parent, arrayKey) || !Array.isArray(parent[arrayKey])) {
          setOwnProp(parent, arrayKey, []);
        }
        targetArray = parent[arrayKey];
      }
      for (let i = 0; i < parsedValue.length; i += 1) {
        targetArray[spec.start + i] = parsedValue[i];
      }
      continue;
    }

    throw new Error(`Unknown JSON path spec kind '${spec.kind}'`);
  }

  return root;
};

/**
 * Deep structural comparison verifying that translated JSON preserves exact keys,
 * array lengths, and non-string primitive values (numbers, booleans, null).
 */
export const compareJsonStructure = (source, translated, pathPrefix = "$") => {
  const findings = [];
  const srcType = classifyJsonType(source);
  const dstType = classifyJsonType(translated);

  if (srcType !== dstType) {
    findings.push({
      kind: "type-mismatch",
      path: pathPrefix,
      expected: srcType,
      actual: dstType,
    });
    return findings;
  }

  if (srcType === "number" || srcType === "boolean" || srcType === "null") {
    if (source !== translated) {
      findings.push({
        kind: "primitive-changed",
        path: pathPrefix,
        expected: source,
        actual: translated,
      });
    }
    return findings;
  }

  if (srcType === "array") {
    if (source.length !== translated.length) {
      findings.push({
        kind: "array-length-mismatch",
        path: pathPrefix,
        expected: source.length,
        actual: translated.length,
      });
      return findings;
    }
    for (let i = 0; i < source.length; i += 1) {
      findings.push(...compareJsonStructure(source[i], translated[i], `${pathPrefix}[${i}]`));
    }
    return findings;
  }

  if (srcType === "object") {
    const srcKeys = Object.keys(source);
    const dstKeys = Object.keys(translated);
    const missing = srcKeys.filter((k) => !hasOwn(translated, k));
    const extra = dstKeys.filter((k) => !hasOwn(source, k));
    if (missing.length > 0 || extra.length > 0) {
      findings.push({
        kind: "key-mismatch",
        path: pathPrefix,
        missing,
        extra,
      });
    }
    for (const key of srcKeys) {
      if (hasOwn(translated, key)) {
        const keyPath = /^[a-zA-Z_$][a-zA-Z0-9_$-]*$/.test(key)
          ? `${pathPrefix}.${key}`
          : `${pathPrefix}[${JSON.stringify(key)}]`;
        findings.push(
          ...compareJsonStructure(source[key], translated[key], keyPath)
        );
      }
    }
  }

  return findings;
};
