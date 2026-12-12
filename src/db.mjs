import { DatabaseSync } from "node:sqlite";
import { mkdir } from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { DEFAULT_MAX_RETRIES } from "./constants.mjs";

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
  const dbPath = dbPathFor(workDir);
  if (!readonly) {
    await mkdir(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath, { readOnly: readonly });
  if (!readonly) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
  }
  return db;
};

export const ensureTables = (db, mode) => {
  const stmts = mode === "markdown" ? MARKDOWN_DDL : mode === "json" ? JSON_DDL : null;
  if (!stmts) throw new Error(`Unknown mode '${mode}'`);
  for (const sql of stmts) db.exec(sql);
};

export const setMeta = (db, key, value) => {
  db.prepare(
    `INSERT INTO run_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, String(value));
};

export const getMeta = (db, key) => {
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

export const enqueueMarkdownJobs = (db, segments, languageCodes) => {
  ensureTables(db, "markdown");
  return runTransaction(db, () => {
    const existing = db.prepare(`SELECT COUNT(*) AS c FROM translation_jobs`).get().c;
    if (existing > 0) {
      return { inserted: 0, existing, passthroughCompleted: 0 };
    }

    const insertJob = db.prepare(
      `INSERT INTO translation_jobs (
        id, segment_index, segment_type, segment_content, passthrough,
        preceding_context, following_context, status, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
  const res = db
    .prepare(`UPDATE ${table} SET status = 'pending', started_at = NULL WHERE status = 'processing'`)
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
  return db
    .prepare(
      `SELECT * FROM ${table}
       WHERE status IN ${statuses} AND retry_count < ?
       ORDER BY ${orderCol}`
    )
    .all(maxRetries);
};

export const claimJobBatch = (
  db,
  mode,
  { size = 5, maxRetries = DEFAULT_MAX_RETRIES, expectedLanguageCodes = [] } = {}
) => {
  const table = mode === "markdown" ? "translation_jobs" : "json_translation_jobs";
  const orderCol = mode === "markdown" ? "segment_index" : "job_index";

  return runTransaction(db, () => {
    const rows = db
      .prepare(
        `SELECT * FROM ${table}
         WHERE status IN ('pending', 'failed') AND retry_count < ?
         ORDER BY ${orderCol}
         LIMIT ?`
      )
      .all(maxRetries, size);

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
    return db
      .prepare(
        `SELECT r.translated_content, j.segment_index, j.segment_type, j.passthrough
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
 * Deterministic bounded-concurrency batch runner with retries (matches job-kits runBatch semantics).
 */
export const runBatch = async ({ jobs, processor, concurrency = 10, maxRetries = DEFAULT_MAX_RETRIES, onProgress = null }) => {
  const completed = [];
  const failed = [];
  const limit = Math.max(1, concurrency);
  let cursor = 0;

  const worker = async () => {
    while (cursor < jobs.length) {
      const idx = cursor++;
      const job = jobs[idx];
      let attempt = 0;
      while (attempt <= maxRetries) {
        try {
          await processor(job, { attempt, index: idx, total: jobs.length });
          completed.push(job);
          if (onProgress) onProgress({ status: "complete", job, completed: completed.length, failed: failed.length, total: jobs.length });
          break;
        } catch (err) {
          attempt += 1;
          if (attempt > maxRetries) {
            failed.push({ job, error: err });
            if (onProgress) onProgress({ status: "failed", job, error: err, completed: completed.length, failed: failed.length, total: jobs.length });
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
