import { mkdir, stat } from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_MAX_RETRIES } from "./constants.mjs";

let cachedSqlite = null;

/**
 * Lazy-load Node's built-in `node:sqlite` while suppressing ONLY the noisy
 * `ExperimentalWarning: SQLite` message on stderr (all other warnings stay intact).
 */
const loadSqlite = async () => {
  if (cachedSqlite) return cachedSqlite;
  const origEmitWarning = process.emitWarning;
  process.emitWarning = (warning, ...args) => {
    const msg = typeof warning === "string" ? warning : warning?.message || "";
    const type = typeof args[0] === "string" ? args[0] : warning?.name || args[0]?.type || "";
    if (msg.includes("SQLite") && (type === "ExperimentalWarning" || !type)) {
      return;
    }
    return origEmitWarning.call(process, warning, ...args);
  };
  try {
    cachedSqlite = await import("node:sqlite");
    return cachedSqlite;
  } finally {
    process.emitWarning = origEmitWarning;
  }
};

export const META_DDL = `
  CREATE TABLE IF NOT EXISTS run_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )
`;

export const MARKDOWN_DDL = [
  META_DDL,
  `CREATE TABLE IF NOT EXISTS translation_jobs (
    id TEXT PRIMARY KEY,
    segment_index INTEGER NOT NULL UNIQUE,
    segment_type TEXT NOT NULL,
    segment_content TEXT NOT NULL,
    separator TEXT,
    passthrough INTEGER NOT NULL DEFAULT 0,
    preceding_context TEXT,
    following_context TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    retry_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    started_at TEXT,
    completed_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS translation_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL REFERENCES translation_jobs(id) ON DELETE CASCADE,
    language_code TEXT NOT NULL,
    translated_content TEXT NOT NULL,
    extracted_terms TEXT,
    localized_terms TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(job_id, language_code)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_md_jobs_status ON translation_jobs(status)`,
  `CREATE INDEX IF NOT EXISTS idx_md_jobs_segment ON translation_jobs(segment_index)`,
  `CREATE INDEX IF NOT EXISTS idx_md_results_job ON translation_results(job_id)`,
];

export const JSON_DDL = [
  META_DDL,
  `CREATE TABLE IF NOT EXISTS json_translation_jobs (
    id TEXT PRIMARY KEY,
    job_index INTEGER NOT NULL UNIQUE,
    key_name TEXT NOT NULL,
    path_json TEXT NOT NULL,
    value_content TEXT NOT NULL,
    value_type TEXT NOT NULL,
    passthrough INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    retry_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    started_at TEXT,
    completed_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS json_translation_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL REFERENCES json_translation_jobs(id) ON DELETE CASCADE,
    language_code TEXT NOT NULL,
    translated_value TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(job_id, language_code)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_json_jobs_status ON json_translation_jobs(status)`,
  `CREATE INDEX IF NOT EXISTS idx_json_jobs_index ON json_translation_jobs(job_index)`,
  `CREATE INDEX IF NOT EXISTS idx_json_results_job ON json_translation_results(job_id)`,
];

export const dbPathFor = (workDir) => path.join(workDir, "translation.db");

export const openWorkdirDB = async (workDir, { readonly = false } = {}) => {
  const { DatabaseSync } = await loadSqlite();
  const dbPath = dbPathFor(workDir);
  if (readonly) {
    // Ensure we never create a missing DB file on a read-only open
    await stat(dbPath);
    // Open with PRAGMA query_only = ON when the file/dir is writable so SQLite
    // cleans up -wal/-shm on close() instead of leaving stale sidecars behind.
    // Fall back to immutable / readOnly handles on OS-level read-only paths.
    try {
      const db = new DatabaseSync(dbPath);
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("PRAGMA query_only = ON");
      return db;
    } catch {
      const hasWal = await stat(`${dbPath}-wal`).then(() => true, () => false);
      const target = hasWal ? dbPath : `${pathToFileURL(dbPath).href}?immutable=1`;
      const db = new DatabaseSync(target, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout = 5000");
      } catch {
        // Ignore on immutable/read-only handles if unsupported
      }
      return db;
    }
  }
  await mkdir(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  return db;
};

const tableHasColumn = (db, tableName, columnName) => {
  try {
    const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
    return cols.some((c) => c.name === columnName);
  } catch {
    return false;
  }
};

export const ensureTables = (db, mode) => {
  const stmts = mode === "markdown" ? MARKDOWN_DDL : mode === "json" ? JSON_DDL : null;
  if (!stmts) throw new Error(`Unknown mode '${mode}'`);
  for (const sql of stmts) db.exec(sql);
  // Migrate pre-existing markdown DBs cleanly if created before `separator` column existed
  if (mode === "markdown" && !tableHasColumn(db, "translation_jobs", "separator")) {
    db.exec(`ALTER TABLE translation_jobs ADD COLUMN separator TEXT`);
  }
};

export const setMeta = (db, key, value) => {
  db.prepare(
    `INSERT INTO run_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, String(value));
};

export const getMeta = (db, key) => {
  const exists = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'run_meta'`)
    .get();
  if (!exists) return null;
  const row = db.prepare(`SELECT value FROM run_meta WHERE key = ?`).get(key);
  return row ? row.value : null;
};

const runTransaction = (db, fn) => {
  db.exec("BEGIN");
  try {
    const res = fn();
    db.exec("COMMIT");
    return res;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
};

export const enqueueMarkdownJobs = (db, segments, languageCodes, { eol = "\n" } = {}) => {
  ensureTables(db, "markdown");
  return runTransaction(db, () => {
    const existing = db.prepare(`SELECT COUNT(*) AS c FROM translation_jobs`).get().c;
    if (existing > 0) {
      return { inserted: 0, existing, passthroughCompleted: 0 };
    }

    const insertJob = db.prepare(
      `INSERT INTO translation_jobs (
        id, segment_index, segment_type, segment_content, separator, passthrough,
        preceding_context, following_context, status, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insertResult = db.prepare(
      `INSERT OR IGNORE INTO translation_results (
        job_id, language_code, translated_content, extracted_terms, localized_terms
      ) VALUES (?, ?, ?, NULL, NULL)`
    );

    let passthroughCompleted = 0;
    for (const seg of segments) {
      const id = crypto.randomUUID();
      const isPassthrough = seg.passthrough ? 1 : 0;
      const status = isPassthrough ? "complete" : "pending";
      const completedAt = isPassthrough ? new Date().toISOString() : null;
      insertJob.run(
        id,
        seg.index,
        seg.type,
        seg.content,
        typeof seg.separator === "string" ? seg.separator : null,
        isPassthrough,
        seg.precedingContext ?? null,
        seg.followingContext ?? null,
        status,
        completedAt
      );
      if (isPassthrough) {
        for (const lang of languageCodes) {
          insertResult.run(id, lang, seg.content);
        }
        passthroughCompleted += 1;
      }
    }

    setMeta(db, "mode", "markdown");
    setMeta(db, "markdown_eol", eol === "\r\n" ? "\r\n" : "\n");
    setMeta(db, "empty_source", segments.length === 0 ? "1" : "0");
    return {
      inserted: segments.length,
      existing: 0,
      passthroughCompleted,
    };
  });
};

export const enqueueJsonJobs = (db, { rootType, jobs }, languageCodes) => {
  ensureTables(db, "json");
  return runTransaction(db, () => {
    const existing = db.prepare(`SELECT COUNT(*) AS c FROM json_translation_jobs`).get().c;
    if (existing > 0) {
      return { inserted: 0, existing, passthroughCompleted: 0 };
    }

    const insertJob = db.prepare(
      `INSERT INTO json_translation_jobs (
        id, job_index, key_name, path_json, value_content, value_type,
        passthrough, status, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insertResult = db.prepare(
      `INSERT OR IGNORE INTO json_translation_results (
        job_id, language_code, translated_value
      ) VALUES (?, ?, ?)`
    );

    let passthroughCompleted = 0;
    for (const job of jobs) {
      const id = crypto.randomUUID();
      const isPassthrough = job.passthrough ? 1 : 0;
      const status = isPassthrough ? "complete" : "pending";
      const completedAt = isPassthrough ? new Date().toISOString() : null;
      insertJob.run(
        id,
        job.jobIndex,
        job.keyName,
        JSON.stringify(job.pathSpec),
        job.valueContent,
        job.valueType,
        isPassthrough,
        status,
        completedAt
      );
      if (isPassthrough) {
        for (const lang of languageCodes) {
          insertResult.run(id, lang, job.valueContent);
        }
        passthroughCompleted += 1;
      }
    }

    setMeta(db, "mode", "json");
    setMeta(db, "json_root_type", rootType);
    return {
      inserted: jobs.length,
      existing: 0,
      passthroughCompleted,
    };
  });
};

export const resetStaleProcessing = (db, mode) => {
  const table = mode === "markdown" ? "translation_jobs" : "json_translation_jobs";
  const exists = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
  if (!exists) return 0;
  const res = db
    .prepare(`UPDATE ${table} SET status = 'pending', started_at = NULL WHERE status = 'processing'`)
    .run();
  return Number(res.changes ?? 0);
};

export const resetFailedJobs = (db, mode) => {
  const table = mode === "markdown" ? "translation_jobs" : "json_translation_jobs";
  const exists = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
  if (!exists) return 0;
  const res = db
    .prepare(
      `UPDATE ${table}
       SET status = 'pending', retry_count = 0, error_message = NULL, started_at = NULL
       WHERE status = 'failed'`
    )
    .run();
  return Number(res.changes ?? 0);
};

export const getCompletedLanguagesForJob = (db, mode, jobId) => {
  const table = mode === "markdown" ? "translation_results" : "json_translation_results";
  return db
    .prepare(`SELECT language_code FROM ${table} WHERE job_id = ?`)
    .all(jobId)
    .map((r) => r.language_code);
};

export const listRunnableJobs = (
  db,
  mode,
  { maxRetries = DEFAULT_MAX_RETRIES, includeProcessing = false } = {}
) => {
  const table = mode === "markdown" ? "translation_jobs" : "json_translation_jobs";
  const orderCol = mode === "markdown" ? "segment_index" : "job_index";
  const statuses = includeProcessing
    ? `('pending', 'failed', 'processing')`
    : `('pending', 'failed')`;
  const retryCap = Math.max(1, Number(maxRetries) || 1);
  return db
    .prepare(
      `SELECT * FROM ${table}
       WHERE status IN ${statuses} AND retry_count < ?
       ORDER BY ${orderCol}`
    )
    .all(retryCap);
};

export const claimJobBatch = (
  db,
  mode,
  { size = 5, maxRetries = DEFAULT_MAX_RETRIES, expectedLanguageCodes = [] } = {}
) => {
  const table = mode === "markdown" ? "translation_jobs" : "json_translation_jobs";
  const orderCol = mode === "markdown" ? "segment_index" : "job_index";
  const safeSize = Math.max(1, Math.floor(Number(size) || 5));
  const retryCap = Math.max(1, Number(maxRetries) || 1);

  return runTransaction(db, () => {
    const rows = db
      .prepare(
        `SELECT * FROM ${table}
         WHERE status IN ('pending', 'failed') AND retry_count < ?
         ORDER BY ${orderCol}
         LIMIT ?`
      )
      .all(retryCap, safeSize);

    const markProcessing = db.prepare(
      `UPDATE ${table} SET status = 'processing', started_at = datetime('now') WHERE id = ?`
    );

    return rows.map((row) => {
      markProcessing.run(row.id);
      const doneLangs = new Set(getCompletedLanguagesForJob(db, mode, row.id));
      const missingLanguages = expectedLanguageCodes.filter((c) => !doneLangs.has(c));
      return {
        ...row,
        missing_languages: missingLanguages,
      };
    });
  });
};

export const saveMarkdownJobResult = (
  db,
  {
    jobId,
    languageCode,
    translatedContent,
    extractedTerms = null,
    localizedTerms = null,
    expectedLanguageCodes = [],
  }
) => {
  return runTransaction(db, () => {
    db.prepare(
      `INSERT INTO translation_results (
        job_id, language_code, translated_content, extracted_terms, localized_terms
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(job_id, language_code) DO UPDATE SET
        translated_content = excluded.translated_content,
        extracted_terms = excluded.extracted_terms,
        localized_terms = excluded.localized_terms`
    ).run(
      jobId,
      languageCode,
      translatedContent,
      extractedTerms ? JSON.stringify(extractedTerms) : null,
      localizedTerms ? JSON.stringify(localizedTerms) : null
    );

    const doneLangs = new Set(getCompletedLanguagesForJob(db, "markdown", jobId));
    const allDone =
      expectedLanguageCodes.length > 0 &&
      expectedLanguageCodes.every((code) => doneLangs.has(code));

    if (allDone) {
      db.prepare(
        `UPDATE translation_jobs
         SET status = 'complete', completed_at = datetime('now'), error_message = NULL
         WHERE id = ?`
      ).run(jobId);
    }

    return { jobComplete: allDone };
  });
};

export const saveJsonJobResult = (
  db,
  { jobId, languageCode, translatedValue, expectedLanguageCodes = [] }
) => {
  return runTransaction(db, () => {
    db.prepare(
      `INSERT INTO json_translation_results (
        job_id, language_code, translated_value
      ) VALUES (?, ?, ?)
      ON CONFLICT(job_id, language_code) DO UPDATE SET
        translated_value = excluded.translated_value`
    ).run(jobId, languageCode, translatedValue);

    const doneLangs = new Set(getCompletedLanguagesForJob(db, "json", jobId));
    const allDone =
      expectedLanguageCodes.length > 0 &&
      expectedLanguageCodes.every((code) => doneLangs.has(code));

    if (allDone) {
      db.prepare(
        `UPDATE json_translation_jobs
         SET status = 'complete', completed_at = datetime('now'), error_message = NULL
         WHERE id = ?`
      ).run(jobId);
    }

    return { jobComplete: allDone };
  });
};

export const markJobProcessing = (db, mode, jobId) => {
  const table = mode === "markdown" ? "translation_jobs" : "json_translation_jobs";
  db.prepare(
    `UPDATE ${table} SET status = 'processing', started_at = datetime('now') WHERE id = ?`
  ).run(jobId);
};

export const markJobComplete = (db, mode, jobId) => {
  const table = mode === "markdown" ? "translation_jobs" : "json_translation_jobs";
  db.prepare(
    `UPDATE ${table} SET status = 'complete', completed_at = datetime('now'), error_message = NULL WHERE id = ?`
  ).run(jobId);
};

export const markJobFailed = (db, mode, jobId, errorMessage) => {
  const table = mode === "markdown" ? "translation_jobs" : "json_translation_jobs";
  db.prepare(
    `UPDATE ${table}
     SET status = 'failed', error_message = ?, retry_count = retry_count + 1
     WHERE id = ?`
  ).run(String(errorMessage || "unknown error"), jobId);
};

export const getJobStats = (db, mode, expectedLanguageCodes = []) => {
  const jobTable = mode === "markdown" ? "translation_jobs" : "json_translation_jobs";
  const resTable = mode === "markdown" ? "translation_results" : "json_translation_results";

  const exists = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(jobTable);
  if (!exists) {
    return {
      initialized: false,
      total: 0,
      passthrough: 0,
      pending: 0,
      processing: 0,
      complete: 0,
      failed: 0,
      byLanguage: {},
    };
  }

  const counts = db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN passthrough = 1 THEN 1 ELSE 0 END) AS passthrough,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) AS processing,
        SUM(CASE WHEN status = 'complete' THEN 1 ELSE 0 END) AS complete,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM ${jobTable}`
    )
    .get();

  const byLanguage = {};
  for (const code of expectedLanguageCodes) {
    const r = db
      .prepare(`SELECT COUNT(*) AS c FROM ${resTable} WHERE language_code = ?`)
      .get(code);
    byLanguage[code] = Number(r?.c ?? 0);
  }

  return {
    initialized: true,
    total: Number(counts.total ?? 0),
    passthrough: Number(counts.passthrough ?? 0),
    pending: Number(counts.pending ?? 0),
    processing: Number(counts.processing ?? 0),
    complete: Number(counts.complete ?? 0),
    failed: Number(counts.failed ?? 0),
    byLanguage,
  };
};

export const fetchOrderedResults = (db, mode, languageCode) => {
  if (mode === "markdown") {
    const hasSep = tableHasColumn(db, "translation_jobs", "separator");
    const selectSep = hasSep ? ", j.separator" : "";
    return db
      .prepare(
        `SELECT r.translated_content, j.segment_index, j.segment_type, j.passthrough${selectSep}
         FROM translation_results r
         JOIN translation_jobs j ON r.job_id = j.id
         WHERE r.language_code = ?
         ORDER BY j.segment_index`
      )
      .all(languageCode);
  }
  return db
    .prepare(
      `SELECT r.translated_value, j.job_index, j.key_name, j.path_json, j.value_type, j.passthrough
       FROM json_translation_results r
       JOIN json_translation_jobs j ON r.job_id = j.id
       WHERE r.language_code = ?
       ORDER BY j.job_index`
    )
    .all(languageCode);
};

export const fetchIncompleteJobIndices = (db, mode) => {
  if (mode === "markdown") {
    return db
      .prepare(
        `SELECT segment_index FROM translation_jobs WHERE status != 'complete' ORDER BY segment_index`
      )
      .all()
      .map((r) => r.segment_index);
  }
  return db
    .prepare(
      `SELECT job_index FROM json_translation_jobs WHERE status != 'complete' ORDER BY job_index`
    )
    .all()
    .map((r) => r.job_index);
};

/**
 * Deterministic bounded-concurrency batch runner with retries.
 * Respects prior `job.retry_count` across resumes so total failures never exceed `maxRetries`.
 */
export const runBatch = async ({
  jobs,
  processor,
  concurrency = 10,
  maxRetries = DEFAULT_MAX_RETRIES,
  onProgress = null,
}) => {
  const completed = [];
  const failed = [];
  const limit = Math.max(1, concurrency);
  let cursor = 0;

  const worker = async () => {
    while (cursor < jobs.length) {
      const idx = cursor++;
      const job = jobs[idx];
      const priorRetries = Number.isInteger(job?.retry_count) ? job.retry_count : 0;
      const totalAllowedAttempts =
        maxRetries <= 0 ? 1 : Math.max(1, maxRetries - priorRetries);
      let attempt = 0;
      while (attempt < totalAllowedAttempts) {
        try {
          await processor(job, { attempt, index: idx, total: jobs.length });
          completed.push(job);
          if (onProgress) {
            onProgress({
              status: "complete",
              job,
              completed: completed.length,
              failed: failed.length,
              total: jobs.length,
            });
          }
          break;
        } catch (err) {
          attempt += 1;
          if (attempt >= totalAllowedAttempts) {
            failed.push({ job, error: err });
            if (onProgress) {
              onProgress({
                status: "failed",
                job,
                error: err,
                completed: completed.length,
                failed: failed.length,
                total: jobs.length,
              });
            }
            break;
          }
        }
      }
    }
  };

  const workers = Array.from({ length: Math.min(limit, jobs.length) }, () => worker());
  await Promise.all(workers);
  return { completed, failed };
};
