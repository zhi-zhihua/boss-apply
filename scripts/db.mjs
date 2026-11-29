/** SQLite is the authoritative ledger; JSON is a recoverable, post-commit snapshot. */
import { DatabaseSync } from 'node:sqlite';
import {
  closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync, constants,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export const DATA_DIR = resolve(process.env.BOSS_APPLY_DATA_DIR || join(homedir(), '.boss-apply'));
export const DB_PATH = join(DATA_DIR, 'boss.db');
export const LEDGER_PATH = join(DATA_DIR, 'ledger.json');
const STAGES = new Set(['greeted', 'uncertain', 'resume_sent', 'replied', 'interview', 'offer', 'rejected', 'withdrawn']);
const ADVANCED_STAGES = new Set(['resume_sent', 'interview', 'offer', 'rejected', 'withdrawn']);
const EVENT_TYPES = new Set(['applied', 'uncertain', 'resume_sent', 'replied', 'stage_changed', 'imported', 'note', 'removed']);
const JOB_FIELDS = ['jobName', 'company', 'address', 'city', 'salary', 'jd', 'experienceName', 'degreeName'];
let db = null;
let currentDbPath = '';
let currentLedgerPath = null;
const now = () => new Date().toISOString();
const text = (value) => value == null ? '' : String(value);
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
function requireJobId(value) {
  const id = text(value).trim();
  if (!id) throw new TypeError('jobId 不能为空');
  return id;
}
function requireStage(value) {
  const stage = text(value).trim();
  if (!STAGES.has(stage)) throw new RangeError(`无效投递阶段：${stage}`);
  return stage;
}
function connection() {
  if (!db) throw new Error('数据库尚未打开，请先调用 openDb(dbPath?)');
  return db;
}
function assertRecoveryClear(target = currentDbPath) {
  if (target && target !== ':memory:' && existsSync(join(dirname(target), 'ledger-recovery-required.json'))) {
    throw new Error(`历史台账恢复待核验：${join(dirname(target), 'ledger-recovery-required.json')}；禁止初始化、迁移及写库/快照`);
  }
}
function inTransaction(work) {
  const database = connection();
  assertRecoveryClear();
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = work(database);
    database.exec('COMMIT');
    return result;
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* preserve original error */ }
    throw error;
  }
}
function tablesSql(suffix = '') {
  const stages = [...STAGES].map((s) => `'${s}'`).join(',');
  const types = [...EVENT_TYPES].map((s) => `'${s}'`).join(',');
  return `
    CREATE TABLE IF NOT EXISTS jobs${suffix} (
      id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id)) > 0),
      jobName TEXT NOT NULL DEFAULT '', company TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT '',
      salary TEXT NOT NULL DEFAULT '', jd TEXT NOT NULL DEFAULT '',
      experienceName TEXT NOT NULL DEFAULT '', degreeName TEXT NOT NULL DEFAULT '',
      first_seen_at TEXT NOT NULL DEFAULT '', last_seen_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS applications${suffix} (
      jobId TEXT PRIMARY KEY NOT NULL REFERENCES jobs${suffix}(id),
      stage TEXT NOT NULL CHECK(stage IN (${stages})),
      applied_at TEXT NOT NULL, updated_at TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
      extra_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(extra_json)),
      resume_at TEXT, deleted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS events${suffix} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jobId TEXT NOT NULL REFERENCES jobs${suffix}(id),
      type TEXT NOT NULL CHECK(type IN (${types})), message TEXT NOT NULL DEFAULT '', at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS replies${suffix} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jobId TEXT NOT NULL REFERENCES jobs${suffix}(id), hr_name TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '', received_at TEXT NOT NULL,
      handled INTEGER NOT NULL DEFAULT 0 CHECK(handled IN (0, 1))
    );`;
}
/** Upgrade old unconstrained four-table DBs transactionally, without dropping history. */
function ensureSchema(database) {
  database.exec('PRAGMA foreign_keys=OFF');
  database.exec('BEGIN IMMEDIATE');
  try {
    database.exec(tablesSql());
    const cols = new Set(database.prepare('PRAGMA table_info(applications)').all().map((r) => r.name));
    const needsUpgrade = !cols.has('extra_json') || !cols.has('deleted_at') || !cols.has('resume_at')
      || database.prepare('PRAGMA foreign_key_list(applications)').all().length === 0;
    if (needsUpgrade) {
      database.exec(tablesSql('_upgrade'));
      const jobs = database.prepare('SELECT * FROM jobs').all();
      const applications = database.prepare('SELECT * FROM applications').all();
      const events = database.prepare('SELECT * FROM events').all();
      const replies = database.prepare('SELECT * FROM replies').all();
      const insertJob = database.prepare(`INSERT OR IGNORE INTO jobs_upgrade
        (id, ${JOB_FIELDS.join(',')}, first_seen_at, last_seen_at) VALUES (${Array(11).fill('?').join(',')})`);
      for (const job of jobs) insertJob.run(requireJobId(job.id), ...JOB_FIELDS.map((f) => text(job[f])), text(job.first_seen_at), text(job.last_seen_at));
      for (const row of [...applications, ...events, ...replies]) {
        insertJob.run(requireJobId(row.jobId), ...Array(10).fill(''));
      }
      const insertApp = database.prepare(`INSERT INTO applications_upgrade
        (jobId, stage, applied_at, updated_at, note, extra_json, resume_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const app of applications) {
        const stage = STAGES.has(app.stage) ? app.stage : 'uncertain';
        insertApp.run(app.jobId, stage, text(app.applied_at), text(app.updated_at),
          text(app.note), app.extra_json || '{}', app.resume_at || null, app.deleted_at || null);
      }
      const insertEvent = database.prepare('INSERT INTO events_upgrade (id, jobId, type, message, at) VALUES (?, ?, ?, ?, ?)');
      for (const event of events) insertEvent.run(event.id, event.jobId, EVENT_TYPES.has(event.type) ? event.type : 'note', text(event.message), text(event.at));
      const insertResumeEvidence = database.prepare('INSERT INTO events_upgrade (jobId, type, message, at) VALUES (?, ?, ?, ?)');
      for (const app of applications) {
        if (app.stage === 'resume_sent' && !events.some((event) => event.jobId === app.jobId && event.type === 'resume_sent')) {
          insertResumeEvidence.run(app.jobId, 'resume_sent', '旧数据库阶段保留的简历发送证据（未知时间不推定）', text(app.resume_at));
        }
      }
      const insertReply = database.prepare('INSERT INTO replies_upgrade (id, jobId, hr_name, content, received_at, handled) VALUES (?, ?, ?, ?, ?, ?)');
      for (const reply of replies) insertReply.run(reply.id, reply.jobId, text(reply.hr_name), text(reply.content), text(reply.received_at), reply.handled ? 1 : 0);
      database.exec(`DROP TABLE replies; DROP TABLE events; DROP TABLE applications; DROP TABLE jobs;
        ALTER TABLE jobs_upgrade RENAME TO jobs;
        ALTER TABLE applications_upgrade RENAME TO applications;
        ALTER TABLE events_upgrade RENAME TO events;
        ALTER TABLE replies_upgrade RENAME TO replies;`);
    }
    database.exec(`CREATE TABLE IF NOT EXISTS ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS applications_stage_idx ON applications(stage, deleted_at);
      CREATE INDEX IF NOT EXISTS applications_applied_idx ON applications(applied_at);
      CREATE INDEX IF NOT EXISTS events_job_idx ON events(jobId, type);
      CREATE INDEX IF NOT EXISTS replies_job_idx ON replies(jobId, handled);
      CREATE INDEX IF NOT EXISTS jobs_company_city_idx ON jobs(company, city);`);
    database.exec('COMMIT');
  } catch (error) {
    try { database.exec('ROLLBACK'); } catch { /* preserve original */ }
    throw error;
  } finally { database.exec('PRAGMA foreign_keys=ON'); }
}
function meta(key) {
  return connection().prepare('SELECT value FROM ledger_meta WHERE key = ?').get(key)?.value;
}
function putMeta(database, key, value) {
  database.prepare('INSERT INTO ledger_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
}
/** A single rename replaces the destination (including Windows/libuv); never remove the old file first. */
function writeJsonAtomic(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = openSync(temporary, 'wx');
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, filePath);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') console.warn(`[boss-apply] 快照临时文件清理失败：${error.message}`); }
  }
}
function snapshotAfterCommit() {
  if (!currentLedgerPath) return;
  try { exportJson(currentLedgerPath); }
  catch (error) {
    // This is not a DB/file atomic transaction. Committed sends must not be retried because a snapshot failed.
    console.warn(`[boss-apply] SQLite 已提交；JSON 快照失败（请勿重复发送）：${error.message}`);
  }
}
function commitWithSnapshot(work) {
  const result = inTransaction(work);
  snapshotAfterCommit();
  return result;
}
/** Validate the whole source before backup/transaction; malformed rows never silently disappear. */
function readLedger(jsonPath, allowMissing = false) {
  const filePath = resolve(jsonPath);
  if (!existsSync(filePath)) {
    if (allowMissing) return { filePath, ledger: { applied: {} }, missing: true };
    throw new Error(`旧台账不存在：${filePath}`);
  }
  let ledger;
  let sourceBytes;
  try { sourceBytes = readFileSync(filePath); ledger = JSON.parse(sourceBytes.toString('utf8')); }
  catch (error) { throw new Error(`旧台账 JSON 无效：${filePath}（${error.message}）`, { cause: error }); }
  if (!object(ledger) || !object(ledger.applied)) throw new TypeError(`旧台账结构无效：${filePath}，应为 { applied: { ... } }`);
  for (const [id, row] of Object.entries(ledger.applied)) {
    if (!id.trim() || id !== id.trim() || !object(row)) throw new TypeError(`旧台账记录无效：${filePath} / ${id}`);
    if (own(row, 'stage') && !STAGES.has(row.stage)) throw new RangeError(`旧台账阶段无效：${filePath} / ${id} / ${row.stage}`);
    for (const field of [...JOB_FIELDS, 'salaryDesc', 'at', 'applied_at', 'updated_at', 'updatedAt', 'resumeAt', 'resumeSentAt', 'resume_at', 'note']) {
      if (own(row, field) && row[field] !== null && typeof row[field] !== 'string') throw new TypeError(`旧台账字段必须为字符串：${id}.${field}`);
    }
  }
  return { filePath, ledger, missing: false, sourceBytes };
}
function backupLedger(filePath, sourceBytes) {
  const backupPath = `${filePath}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.json`;
  // COPYFILE_EXCL and byte verification: any failure blocks migration and every automatic snapshot.
  copyFileSync(filePath, backupPath, constants.COPYFILE_EXCL);
  if (!sourceBytes.equals(readFileSync(backupPath)) || !sourceBytes.equals(readFileSync(filePath))) {
    throw new Error(`旧台账备份校验失败或源文件已变化：${backupPath}`);
  }
  return backupPath;
}
function importLedgerSource(source) {
  assertRecoveryClear();
  const backupPath = source.missing ? null : backupLedger(source.filePath, source.sourceBytes);
  const result = { imported: 0, skipped: 0, corrected: 0, total: 0, sourcePath: source.filePath, backupPath, initialized: true };
  inTransaction((database) => {
    for (const [jobId, row] of Object.entries(source.ledger.applied)) {
      // A tombstone is also an existing application: imports never restore it or modify its job.
      if (database.prepare('SELECT 1 FROM applications WHERE jobId = ?').get(jobId)) { result.skipped += 1; continue; }
      const at = row.at || row.applied_at || '';
      if (!database.prepare('SELECT 1 FROM jobs WHERE id = ?').get(jobId)) {
        writeJob(database, { ...row, jobId }, at || now()); // discovery time, never fabricated application time
      }
      const stage = row.stage || 'uncertain';
      const resumeAt = row.resumeAt || row.resumeSentAt || row.resume_at || null;
      database.prepare(`INSERT INTO applications (jobId, stage, applied_at, updated_at, note, extra_json, resume_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(jobId, stage, at, row.updated_at || row.updatedAt || at, text(row.note), JSON.stringify(row), resumeAt);
      database.prepare('INSERT INTO events (jobId, type, message, at) VALUES (?, ?, ?, ?)')
        .run(jobId, 'imported', `从 ${source.filePath} 迁移；备份 ${backupPath || '无源文件'}`, now());
      if (resumeAt || stage === 'resume_sent') database.prepare('INSERT INTO events (jobId, type, message, at) VALUES (?, ?, ?, ?)').run(jobId, 'resume_sent', '旧台账简历发送证据（未知时间不推定）', resumeAt || '');
      result.imported += 1;
    }
    const top = { ...source.ledger };
    delete top.applied;
    // Preserve first metadata and add previously absent keys; explicit re-import must not overwrite DB edits.
    const previousTop = JSON.parse(meta('top_extra') || '{}');
    putMeta(database, 'top_extra', JSON.stringify({ ...top, ...previousTop }));
    putMeta(database, 'initialized', '1');
    result.total = database.prepare('SELECT COUNT(*) AS count FROM applications WHERE deleted_at IS NULL').get().count;
    putMeta(database, 'last_import', JSON.stringify({ ...result, at: now() }));
  });
  if (backupPath) console.info(`[boss-apply] 旧台账迁移：导入 ${result.imported}，跳过 ${result.skipped}；备份 ${backupPath}`);
  snapshotAfterCommit();
  return result;
}
/** Only this connection's directory is considered. A memory DB never implicitly reads/writes any JSON. */
export function openDb(dbPath = DB_PATH) {
  const target = dbPath === ':memory:' ? ':memory:' : resolve(text(dbPath).trim() || DB_PATH);
  assertRecoveryClear(target);
  if (db) {
    if (target === currentDbPath) return db;
    throw new Error('已有打开的数据库，请先调用 closeDb()');
  }
  if (target !== ':memory:') mkdirSync(dirname(target), { recursive: true });
  const database = new DatabaseSync(target);
  try {
    database.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL');
    ensureSchema(database);
    db = database;
    currentDbPath = target;
    currentLedgerPath = target === ':memory:' ? null : join(dirname(target), 'ledger.json');
    if (meta('initialized') !== '1') {
      if (currentLedgerPath) importLedgerSource(readLedger(currentLedgerPath, true));
      else inTransaction((d) => { putMeta(d, 'initialized', '1'); putMeta(d, 'top_extra', '{}'); });
    }
    return database;
  } catch (error) {
    database.close();
    db = null; currentDbPath = ''; currentLedgerPath = null;
    throw error;
  }
}
function validateJob(job) {
  if (!object(job)) throw new TypeError('job 必须是对象');
  return requireJobId(job.jobId ?? job.id);
}
/** Partial updates change only supplied properties; company and address are never inferred from one another. */
function writeJob(database, job, at = now()) {
  const id = validateJob(job);
  database.prepare('INSERT OR IGNORE INTO jobs (id, first_seen_at, last_seen_at) VALUES (?, ?, ?)').run(id, at, at);
  const fields = JOB_FIELDS.filter((field) => own(job, field) && job[field] !== undefined);
  const values = fields.map((field) => text(job[field]));
  if (!fields.includes('salary') && own(job, 'salaryDesc') && job.salaryDesc !== undefined) { fields.push('salary'); values.push(text(job.salaryDesc)); }
  fields.push('last_seen_at'); values.push(at);
  database.prepare(`UPDATE jobs SET ${fields.map((field) => `${field} = ?`).join(', ')} WHERE id = ?`).run(...values, id);
  return database.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
}
function ensureJob(database, id, at) {
  database.prepare('INSERT OR IGNORE INTO jobs (id, first_seen_at, last_seen_at) VALUES (?, ?, ?)').run(id, at, at);
}
export function upsertJob(job) {
  validateJob(job);
  return commitWithSnapshot((database) => writeJob(database, job));
}
export function getApplication(jobId) {
  const id = requireJobId(jobId);
  const database = connection();
  const application = database.prepare('SELECT * FROM applications WHERE jobId = ?').get(id);
  if (!application) return null;
  return {
    jobId: id, job: database.prepare('SELECT * FROM jobs WHERE id = ?').get(id) || null,
    application,
    events: database.prepare('SELECT * FROM events WHERE jobId = ? ORDER BY id').all(id),
    replies: database.prepare('SELECT * FROM replies WHERE jobId = ? ORDER BY id').all(id),
  };
}
export function listApplications(filter = {}) {
  if (!object(filter)) throw new TypeError('filter 必须是对象');
  const conditions = filter.includeDeleted ? [] : ['a.deleted_at IS NULL'];
  const parameters = [];
  if (filter.stage !== undefined && filter.stage !== '') { conditions.push('a.stage = ?'); parameters.push(requireStage(filter.stage)); }
  for (const field of ['company', 'city']) if (filter[field]) { conditions.push(`j.${field} = ?`); parameters.push(text(filter[field])); }
  if (filter.keyword) {
    conditions.push('(j.jobName LIKE ? OR j.company LIKE ? OR j.jd LIKE ? OR a.note LIKE ?)');
    parameters.push(...Array(4).fill(`%${text(filter.keyword)}%`));
  }
  const limit = filter.limit === undefined ? null : Number(filter.limit);
  if (limit !== null && (!Number.isInteger(limit) || limit < 0)) throw new RangeError('limit 必须是非负整数');
  if (limit !== null) parameters.push(limit);
  return connection().prepare(`SELECT a.*, j.jobName, j.company, j.address, j.city, j.salary, j.jd,
      j.experienceName, j.degreeName, j.first_seen_at, j.last_seen_at
    FROM applications a LEFT JOIN jobs j ON j.id = a.jobId
    ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
    ORDER BY a.applied_at DESC, a.jobId ${limit === null ? '' : 'LIMIT ?'}`).all(...parameters);
}
/** Resume evidence is historical, including tombstones; later stage edits do not permit another send. */
export function hasResumeSent(jobId) {
  const id = requireJobId(jobId);
  const database = connection();
  const app = database.prepare('SELECT stage, resume_at, extra_json FROM applications WHERE jobId = ?').get(id);
  if (app && (app.resume_at || ADVANCED_STAGES.has(app.stage) || JSON.parse(app.extra_json).resumeAt || JSON.parse(app.extra_json).resumeSentAt || JSON.parse(app.extra_json).resume_at)) return true;
  return Boolean(database.prepare(`SELECT 1 FROM events WHERE jobId = ? AND type = 'resume_sent' LIMIT 1`).get(id)
    || database.prepare('SELECT 1 FROM replies WHERE jobId = ? AND handled = 1 LIMIT 1').get(id));
}
function writeApplication(database, id, stage, note, options, eventOverride) {
  const at = now();
  if (options.job !== undefined) {
    const job = options.job;
    if (!object(job)) throw new TypeError('options.job 必须是对象');
    const suppliedId = job.jobId ?? job.id;
    if (suppliedId !== undefined && requireJobId(suppliedId) !== id) throw new TypeError('options.job.jobId 与投递 jobId 不一致');
    writeJob(database, { ...job, jobId: id }, at);
  } else ensureJob(database, id, at);
  const previous = database.prepare('SELECT * FROM applications WHERE jobId = ?').get(id);
  const resumeAt = previous?.resume_at || (stage === 'resume_sent' ? at : null);
  database.prepare(`INSERT INTO applications (jobId, stage, applied_at, updated_at, note, resume_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(jobId) DO UPDATE SET
    stage=excluded.stage, updated_at=excluded.updated_at, note=excluded.note,
    resume_at=excluded.resume_at, deleted_at=NULL`).run(id, stage, previous?.applied_at || at, at, text(note), resumeAt);
  if (stage === 'resume_sent') database.prepare('UPDATE replies SET handled = 1 WHERE jobId = ?').run(id);
  const eventType = stage === 'resume_sent' ? 'resume_sent' : eventOverride || (previous
    ? (previous.stage === stage ? 'note' : EVENT_TYPES.has(stage) ? stage : 'stage_changed')
    : (stage === 'uncertain' ? 'uncertain' : 'applied'));
  database.prepare('INSERT INTO events (jobId, type, message, at) VALUES (?, ?, ?, ?)').run(id, eventType, text(note), at);
  return database.prepare('SELECT * FROM applications WHERE jobId = ?').get(id);
}
export function recordApplication(jobId, stage, note = '', options = {}) {
  const id = requireJobId(jobId);
  const nextStage = requireStage(stage);
  if (!object(options)) throw new TypeError('options 必须是对象');
  return commitWithSnapshot((database) => writeApplication(database, id, nextStage, note, options));
}
export function setStage(jobId, stage, note = '') {
  const id = requireJobId(jobId);
  const nextStage = requireStage(stage);
  return commitWithSnapshot((database) => writeApplication(database, id, nextStage, note, {}, 'stage_changed'));
}
/** Soft deletion preserves resume evidence and audit history. Calling recordApplication restores it. */
export function removeApplication(jobId, options = {}) {
  const id = requireJobId(jobId);
  if (!object(options)) throw new TypeError('options 必须是对象');
  return commitWithSnapshot((database) => {
    const at = now();
    const removed = database.prepare('UPDATE applications SET deleted_at = ?, updated_at = ? WHERE jobId = ? AND deleted_at IS NULL').run(at, at, id).changes > 0;
    if (removed) database.prepare('INSERT INTO events (jobId, type, message, at) VALUES (?, ?, ?, ?)').run(id, 'removed', '软删除投递；保留历史与简历发送证据', at);
    return removed;
  });
}
export function addReply(jobId, hrName, content) {
  const id = requireJobId(jobId);
  return commitWithSnapshot((database) => {
    const at = now(), hr = text(hrName), body = text(content);
    const duplicate = database.prepare('SELECT * FROM replies WHERE jobId = ? AND hr_name = ? AND content = ? ORDER BY id DESC LIMIT 1').get(id, hr, body);
    if (duplicate) return duplicate;
    ensureJob(database, id, at);
    const previous = database.prepare('SELECT * FROM applications WHERE jobId = ?').get(id);
    const handled = hasResumeSent(id) ? 1 : 0;
    const result = database.prepare('INSERT INTO replies (jobId, hr_name, content, received_at, handled) VALUES (?, ?, ?, ?, ?)').run(id, hr, body, at, handled);
    if (previous) {
      // Do not restore tombstones or downgrade advanced stages when a new HR reply arrives.
      database.prepare('UPDATE applications SET stage = ?, updated_at = ? WHERE jobId = ?')
        .run(ADVANCED_STAGES.has(previous.stage) ? previous.stage : 'replied', at, id);
    } else database.prepare('INSERT INTO applications (jobId, stage, applied_at, updated_at, note) VALUES (?, ?, ?, ?, ?)').run(id, 'replied', at, at, '');
    database.prepare('INSERT INTO events (jobId, type, message, at) VALUES (?, ?, ?, ?)').run(id, 'replied', `${hr ? `${hr}：` : ''}${body}`, at);
    return database.prepare('SELECT * FROM replies WHERE id = ?').get(result.lastInsertRowid);
  });
}
export function getStats() {
  const database = connection();
  const total = database.prepare('SELECT COUNT(*) AS count FROM applications WHERE deleted_at IS NULL').get().count;
  const group = (expression) => Object.fromEntries(database.prepare(`SELECT COALESCE(NULLIF(${expression}, ''), '未填写') AS name, COUNT(*) AS count
    FROM applications a LEFT JOIN jobs j ON j.id = a.jobId WHERE a.deleted_at IS NULL
    GROUP BY COALESCE(NULLIF(${expression}, ''), '未填写') ORDER BY count DESC, name`).all().map((row) => [row.name, row.count]));
  return { total, byStage: group('a.stage'), byCity: group('j.city'), byCompany: group('j.company') };
}
/** Pure return by default. Explicit writes can fail, but will never erase the previous destination first. */
export function exportJson(outPath) {
  assertRecoveryClear();
  const rows = connection().prepare(`SELECT a.*, j.jobName, j.company, j.address, j.city, j.salary, j.jd, j.experienceName, j.degreeName
    FROM applications a LEFT JOIN jobs j ON j.id = a.jobId WHERE a.deleted_at IS NULL ORDER BY a.applied_at, a.jobId`).all();
  const snapshot = { ...JSON.parse(meta('top_extra') || '{}'), applied: {} };
  for (const row of rows) {
    const extra = JSON.parse(row.extra_json);
    const value = { ...extra, jobName: row.jobName || '', company: row.company || '', city: row.city || '', salary: row.salary || '', at: row.applied_at, stage: row.stage };
    for (const field of ['address', 'jd', 'experienceName', 'degreeName']) if (row[field] || own(extra, field)) value[field] = row[field] || '';
    if (row.note || own(extra, 'note')) value.note = row.note;
    if (row.resume_at) value.resumeAt = row.resume_at;
    if (own(extra, 'updated_at')) value.updated_at = row.updated_at;
    if (own(extra, 'updatedAt')) value.updatedAt = row.updated_at;
    if (own(extra, 'applied_at')) value.applied_at = row.applied_at;
    Object.defineProperty(snapshot.applied, row.jobId, { value, enumerable: true, configurable: true, writable: true });
  }
  if (outPath !== undefined) {
    if (!text(outPath).trim()) throw new TypeError('outPath 不能为空');
    writeJsonAtomic(resolve(outPath), snapshot);
  }
  return snapshot;
}
export function importFromLedger(jsonPath) {
  connection();
  const sourcePath = jsonPath === undefined ? currentLedgerPath : text(jsonPath).trim();
  if (!sourcePath) throw new Error('内存库 importFromLedger 必须显式指定 JSON 路径；不会读取默认用户台账');
  return importLedgerSource(readLedger(sourcePath));
}
export function closeDb() {
  if (!db) return;
  try { db.close(); }
  finally { db = null; currentDbPath = ''; currentLedgerPath = null; }
}
