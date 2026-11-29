import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import fsDefault from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// Every file, including the configured default, is synthetic and beneath one mkdtemp root.
const root = fs.mkdtempSync(join(tmpdir(), 'boss-db-tests-'));
const previousDataDir = process.env.BOSS_APPLY_DATA_DIR;
process.env.BOSS_APPLY_DATA_DIR = join(root, 'configured-default');
const api = await import('../scripts/db.mjs');
const {
  DATA_DIR, DB_PATH, LEDGER_PATH, openDb, closeDb, upsertJob, recordApplication,
  getApplication, listApplications, setStage, removeApplication, addReply,
  getStats, exportJson, importFromLedger, hasResumeSent,
} = api;
const dirs = [];
function fixture(name) {
  const dir = fs.mkdtempSync(join(root, `${name}-`));
  dirs.push(dir);
  return { dir, dbPath: join(dir, 'boss.db'), ledgerPath: join(dir, 'ledger.json') };
}
function putLedger(path, ledger) { fs.writeFileSync(path, JSON.stringify(ledger, null, 2)); }
function syntheticLedger(count = 121) {
  const applied = {};
  for (let index = 0; index < count; index++) {
    applied[`job-${index}`] = {
      jobName: `质量岗${index}`, company: index === 0 ? '质量岗0' : `原公司${index}`,
      city: '长沙', salary: '8-10K', address: index === 1 ? '真实address字段' : '',
      at: `2026-01-${String(index % 28 + 1).padStart(2, '0')}T10:00:00.000Z`,
      stage: index % 3 === 0 ? 'resume_sent' : 'greeted',
      source: { channel: 'synthetic', index }, arbitraryFlag: false,
      ...(index === 1 ? { resumeAt: '2026-02-01T00:00:00.000Z' } : {}),
      ...(index === 2 ? { resumeSentAt: '2026-02-02T00:00:00.000Z' } : {}),
    };
  }
  return { applied, conversations: { c1: { handled: true } }, version: 7, extra: ['keep', 42] };
}
function mockFs(name, replacement, work) {
  const original = fsDefault[name];
  fsDefault[name] = replacement;
  syncBuiltinESMExports();
  try { return work(original); }
  finally { fsDefault[name] = original; syncBuiltinESMExports(); }
}
afterEach(() => closeDb());
after(() => {
  closeDb();
  if (previousDataDir === undefined) delete process.env.BOSS_APPLY_DATA_DIR;
  else process.env.BOSS_APPLY_DATA_DIR = previousDataDir;
  // root is the exact path returned by mkdtempSync above, never the user's data directory.
  fs.rmSync(root, { recursive: true, force: true });
});

test('exports old 12 functions, new paths and historical resume helper', () => {
  const old = ['openDb', 'upsertJob', 'getApplication', 'listApplications', 'recordApplication', 'setStage', 'removeApplication', 'addReply', 'getStats', 'exportJson', 'importFromLedger', 'closeDb'];
  for (const name of [...old, 'hasResumeSent']) assert.equal(typeof api[name], 'function');
  assert.equal(DATA_DIR, join(root, 'configured-default'));
  assert.equal(DB_PATH, join(DATA_DIR, 'boss.db'));
  assert.equal(LEDGER_PATH, join(DATA_DIR, 'ledger.json'));
});

test('121 synthetic rows auto-migrate with byte backup, extensions, audit and idempotence', () => {
  const f = fixture('migration');
  const original = syntheticLedger();
  putLedger(f.ledgerPath, original);
  const raw = fs.readFileSync(f.ledgerPath, 'utf8');
  const database = openDb(f.dbPath);
  assert.equal(getStats().total, 121);
  const audit = JSON.parse(database.prepare("SELECT value FROM ledger_meta WHERE key='last_import'").get().value);
  assert.equal(audit.imported, 121);
  assert.equal(audit.sourcePath, f.ledgerPath);
  assert.equal(fs.readFileSync(audit.backupPath, 'utf8'), raw);
  assert.equal(getApplication('job-0').job.company, '质量岗0');
  assert.equal(getApplication('job-0').job.address, '');
  assert.equal(getApplication('job-1').job.address, '真实address字段');
  assert.equal(hasResumeSent('job-1'), true);
  assert.equal(hasResumeSent('job-2'), true);
  assert.ok(getApplication('job-2').events.some((e) => e.type === 'resume_sent'));
  const snapshot = exportJson();
  assert.deepEqual(snapshot.conversations, original.conversations);
  assert.deepEqual(snapshot.extra, original.extra);
  assert.deepEqual(snapshot.applied['job-1'].source, original.applied['job-1'].source);
  assert.equal(snapshot.applied['job-2'].resumeSentAt, original.applied['job-2'].resumeSentAt);
  assert.equal(snapshot.applied['job-1'].arbitraryFlag, false);
  const eventCount = database.prepare('SELECT COUNT(*) AS count FROM events').get().count;
  const second = importFromLedger();
  assert.equal(second.imported, 0);
  assert.equal(second.skipped, 121);
  assert.equal(second.corrected, 0);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM events').get().count, eventCount);
  closeDb();
  openDb(f.dbPath);
  assert.equal(getStats().total, 121);
});

test('first upsert and explicit export cannot clear an unmigrated legacy source', () => {
  const f = fixture('write-before-import');
  putLedger(f.ledgerPath, syntheticLedger());
  openDb(f.dbPath);
  upsertJob({ jobId: 'new-search', company: '独立公司' });
  exportJson(f.ledgerPath);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8')).applied).length, 121);
});

test('malformed source blocks open and leaves bytes intact before any snapshot', () => {
  for (const raw of ['{bad-json', JSON.stringify({ applied: { broken: null } }), JSON.stringify({ applied: { bad: { stage: 'invalid' } } }), '']) {
    const f = fixture('malformed');
    fs.writeFileSync(f.ledgerPath, raw);
    assert.throws(() => openDb(f.dbPath), /无效/);
    assert.equal(fs.readFileSync(f.ledgerPath, 'utf8'), raw);
    assert.throws(() => upsertJob({ jobId: 'x' }), /尚未打开/);
  }
});

test('recovery-required marker blocks open, later writes and export without touching old source', () => {
  const f = fixture('recovery-block');
  putLedger(f.ledgerPath, syntheticLedger(2));
  const raw = fs.readFileSync(f.ledgerPath, 'utf8');
  const marker = join(f.dir, 'ledger-recovery-required.json');
  fs.writeFileSync(marker, '{"synthetic":true}');
  assert.throws(() => openDb(f.dbPath), /历史台账恢复待核验/);
  assert.equal(fs.existsSync(f.dbPath), false);
  assert.equal(fs.readFileSync(f.ledgerPath, 'utf8'), raw);
  fs.unlinkSync(marker); // exact synthetic fixture path, never a real recovery marker
  openDb(f.dbPath);
  const snapshot = fs.readFileSync(f.ledgerPath, 'utf8');
  fs.writeFileSync(marker, '{}');
  assert.throws(() => recordApplication('blocked', 'greeted'), /历史台账恢复待核验/);
  assert.throws(() => exportJson(), /历史台账恢复待核验/);
  assert.throws(() => exportJson(f.ledgerPath), /历史台账恢复待核验/);
  assert.throws(() => importFromLedger(), /历史台账恢复待核验/);
  assert.equal(getApplication('blocked'), null);
  assert.equal(fs.readFileSync(f.ledgerPath, 'utf8'), snapshot);
});

test('backup failure blocks initialization and preserves every legacy row', () => {
  const f = fixture('backup-fail');
  putLedger(f.ledgerPath, syntheticLedger());
  const raw = fs.readFileSync(f.ledgerPath, 'utf8');
  mockFs('copyFileSync', () => { throw Object.assign(new Error('synthetic backup denied'), { code: 'EACCES' }); }, () => {
    assert.throws(() => openDb(f.dbPath), /backup denied/);
  });
  assert.equal(fs.readFileSync(f.ledgerPath, 'utf8'), raw);
  openDb(f.dbPath);
  assert.equal(getStats().total, 121);
});

test('memory and custom file DB never implicitly use configured default data', () => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(LEDGER_PATH, 'default sentinel must not be read');
  openDb(':memory:');
  recordApplication('memory', 'greeted');
  assert.equal(exportJson().applied.memory.stage, 'greeted');
  assert.throws(() => importFromLedger(), /显式指定/);
  assert.equal(fs.existsSync(DB_PATH), false);
  assert.equal(fs.readFileSync(LEDGER_PATH, 'utf8'), 'default sentinel must not be read');
  closeDb();
  const f = fixture('custom-isolation');
  openDb(f.dbPath);
  recordApplication('custom', 'greeted');
  assert.equal(JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8')).applied.custom.stage, 'greeted');
  assert.equal(fs.existsSync(DB_PATH), false);
  assert.equal(fs.readFileSync(LEDGER_PATH, 'utf8'), 'default sentinel must not be read');
});

test('import uses explicit isolated source for memory; missing and malformed paths are errors', () => {
  const f = fixture('explicit-import');
  openDb(':memory:');
  assert.throws(() => importFromLedger(f.ledgerPath), /不存在/);
  fs.writeFileSync(f.ledgerPath, '{}');
  assert.throws(() => importFromLedger(f.ledgerPath), /结构无效/);
  putLedger(f.ledgerPath, syntheticLedger(1));
  const raw = fs.readFileSync(f.ledgerPath, 'utf8');
  const result = importFromLedger(f.ledgerPath);
  assert.equal(result.imported, 1);
  assert.equal(fs.readFileSync(f.ledgerPath, 'utf8'), raw, 'memory import never snapshots over its source');
});

test('partial upsert preserves seven omitted fields and first_seen_at; null explicitly clears', () => {
  openDb(':memory:');
  const first = upsertJob({ jobId: 'partial', jobName: 'QA', company: '真实公司', address: '地址', city: '长沙', salaryDesc: '12K', jd: 'JD', experienceName: '1年', degreeName: '本科' });
  const partial = upsertJob({ jobId: 'partial', company: '手改公司' });
  for (const field of ['jobName', 'address', 'city', 'salary', 'jd', 'experienceName', 'degreeName', 'first_seen_at']) assert.equal(partial[field], first[field]);
  assert.equal(partial.company, '手改公司');
  assert.equal(upsertJob({ jobId: 'partial', company: undefined }).company, '手改公司');
  assert.equal(upsertJob({ jobId: 'partial', address: null }).address, '');
});

test('explicit re-import skips existing IDs without overwriting hand-edited company/stage/times', () => {
  const f = fixture('manual-edit');
  putLedger(f.ledgerPath, syntheticLedger(1));
  const database = openDb(f.dbPath);
  upsertJob({ jobId: 'job-0', company: '用户手改公司', address: '用户手改地址' });
  setStage('job-0', 'interview', '用户备注');
  database.prepare('UPDATE applications SET applied_at=?, updated_at=? WHERE jobId=?').run('2000-01-01', '2001-01-01', 'job-0');
  const jobBefore = { ...getApplication('job-0').job };
  const appBefore = { ...getApplication('job-0').application };
  const external = join(f.dir, 'old-source.json');
  putLedger(external, syntheticLedger(1));
  assert.equal(importFromLedger(external).skipped, 1);
  assert.deepEqual({ ...getApplication('job-0').job }, jobBefore);
  assert.deepEqual({ ...getApplication('job-0').application }, appBefore);
});

test('recordApplication fourth-argument job is atomic, validates IDs and supports old 3 args/stubs', () => {
  const database = openDb(':memory:');
  const app = recordApplication('atomic', 'greeted', 'sent', { job: { jobName: '岗位', company: '公司', address: '真实地址' } });
  assert.equal(app.stage, 'greeted');
  assert.equal(getApplication('atomic').job.company, '公司');
  assert.throws(() => recordApplication('atomic', 'resume_sent', 'failed', { job: { jobId: 'different', company: '不应写' } }), /不一致/);
  assert.equal(getApplication('atomic').application.stage, 'greeted');
  assert.equal(getApplication('atomic').job.company, '公司');
  database.exec("CREATE TRIGGER synthetic_event_failure BEFORE INSERT ON events WHEN NEW.jobId='rollback' BEGIN SELECT RAISE(ABORT, 'synthetic event denied'); END");
  assert.throws(() => recordApplication('rollback', 'greeted', '', { job: { company: '不能残留' } }), /event denied/);
  assert.equal(database.prepare("SELECT * FROM jobs WHERE id='rollback'").get(), undefined);
  assert.equal(getApplication('rollback'), null);
  recordApplication('stub', 'greeted', 'old signature');
  assert.equal(getApplication('stub').job.company, '');
});

test('FK/CHECK/index/busy_timeout prevent dangling jobs and illegal states/handled', () => {
  const database = openDb(':memory:');
  assert.equal(database.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  assert.ok(database.prepare('PRAGMA foreign_key_list(applications)').all().length);
  assert.ok(database.prepare('PRAGMA index_list(events)').all().some((r) => r.name === 'events_job_idx'));
  assert.throws(() => database.prepare("INSERT INTO applications (jobId,stage,applied_at,updated_at) VALUES ('missing','greeted','t','t')").run(), /FOREIGN KEY/);
  recordApplication('valid', 'greeted');
  assert.throws(() => database.prepare("UPDATE applications SET stage='illegal' WHERE jobId='valid'").run(), /CHECK/);
  assert.throws(() => database.prepare("INSERT INTO replies (jobId,hr_name,content,received_at,handled) VALUES ('valid','','','t',7)").run(), /CHECK/);
  assert.throws(() => recordApplication('bad-stage', 'illegal'), /无效/);
});

test('resume evidence survives stage edits; record/setStage mark all matching replies handled', () => {
  openDb(':memory:');
  addReply('resume', 'HR', '请发简历');
  assert.equal(hasResumeSent('resume'), false);
  recordApplication('resume', 'resume_sent', '附件成功');
  const first = getApplication('resume').application.resume_at;
  assert.ok(first);
  assert.equal(getApplication('resume').replies[0].handled, 1);
  setStage('resume', 'greeted');
  assert.equal(hasResumeSent('resume'), true);
  setStage('resume', 'resume_sent');
  assert.equal(getApplication('resume').application.resume_at, first);
  assert.equal(exportJson().applied.resume.resumeAt, first);
  addReply('set', 'HR2', '简历？');
  setStage('set', 'resume_sent');
  assert.equal(getApplication('set').replies[0].handled, 1);
  addReply('handled-only', '', 'old');
  const database = openDb(':memory:');
  database.prepare("UPDATE replies SET handled=1 WHERE jobId='handled-only'").run();
  assert.equal(hasResumeSent('handled-only'), true);
});

test('HR replies are logged/deduplicated without downgrading resume/interview/terminal stages', () => {
  openDb(':memory:');
  for (const stage of ['resume_sent', 'interview', 'offer', 'rejected', 'withdrawn']) {
    recordApplication(stage, stage);
    const reply = addReply(stage, 'HR', '新回复');
    assert.equal(getApplication(stage).application.stage, stage);
    assert.equal(reply.handled, 1);
    assert.equal(addReply(stage, 'HR', '新回复').id, reply.id);
    assert.equal(getApplication(stage).replies.length, 1);
    assert.ok(getApplication(stage).events.some((e) => e.type === 'replied'));
  }
});

test('soft deletion excludes list/stats/export, retains events/replies, and allows deliberate restoration', () => {
  openDb(':memory:');
  recordApplication('deleted', 'resume_sent');
  addReply('deleted', 'HR', '收到');
  const count = getApplication('deleted').events.length;
  assert.equal(removeApplication('deleted'), true);
  assert.equal(removeApplication('deleted'), false);
  assert.ok(getApplication('deleted').application.deleted_at);
  assert.equal(getApplication('deleted').events.length, count + 1);
  assert.equal(getApplication('deleted').replies.length, 1);
  assert.equal(listApplications().length, 0);
  assert.equal(listApplications({ includeDeleted: true }).length, 1);
  assert.equal(getStats().total, 0);
  assert.deepEqual(exportJson().applied, {});
  assert.equal(hasResumeSent('deleted'), true);
  addReply('deleted', 'HR', '追加');
  assert.ok(getApplication('deleted').application.deleted_at);
  recordApplication('deleted', 'greeted', '主动恢复');
  assert.equal(getApplication('deleted').application.deleted_at, null);
  assert.equal(listApplications().length, 1);
  assert.equal(hasResumeSent('deleted'), true);
});

test('initialized marker prevents resurrection after deleting every row and reopening stale JSON', () => {
  const f = fixture('no-resurrection');
  const old = syntheticLedger(3);
  putLedger(f.ledgerPath, old);
  const database = openDb(f.dbPath);
  for (const row of listApplications()) removeApplication(row.jobId);
  assert.equal(getStats().total, 0);
  putLedger(f.ledgerPath, old); // simulate stale external JSON, which is no longer authoritative
  closeDb();
  openDb(f.dbPath);
  assert.equal(getStats().total, 0);
  assert.equal(importFromLedger().skipped, 3);
  assert.equal(getStats().total, 0);
});

test('even a directly emptied applications table does not reimport stale JSON after initialization', () => {
  const f = fixture('direct-empty');
  const old = syntheticLedger(2);
  putLedger(f.ledgerPath, old);
  const database = openDb(f.dbPath);
  database.exec('DELETE FROM applications');
  closeDb();
  putLedger(f.ledgerPath, old);
  openDb(f.dbPath);
  assert.equal(getStats().total, 0);
});

test('snapshot rename failure preserves old bytes and committed result, warns instead of throwing', () => {
  const f = fixture('snapshot-fail');
  openDb(f.dbPath);
  recordApplication('first', 'greeted');
  const old = fs.readFileSync(f.ledgerPath, 'utf8');
  const warnings = [];
  const previousWarn = console.warn;
  console.warn = (value) => warnings.push(value);
  try {
    mockFs('renameSync', () => { throw Object.assign(new Error('synthetic snapshot denied'), { code: 'EACCES' }); }, () => {
      const result = recordApplication('committed-send', 'resume_sent', 'successful browser evidence', { job: { company: 'Committed' } });
      assert.equal(result.stage, 'resume_sent');
      assert.equal(getApplication('committed-send').job.company, 'Committed');
      assert.equal(hasResumeSent('committed-send'), true);
      assert.equal(fs.readFileSync(f.ledgerPath, 'utf8'), old);
      assert.throws(() => exportJson(f.ledgerPath), /snapshot denied/);
      assert.equal(fs.readFileSync(f.ledgerPath, 'utf8'), old);
    });
  } finally { console.warn = previousWarn; }
  assert.ok(warnings.some((w) => /SQLite 已提交.*请勿重复发送/.test(w)));
  assert.equal(fs.readdirSync(f.dir).filter((n) => n.endsWith('.tmp')).length, 0);
  exportJson(f.ledgerPath);
  assert.equal(JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8')).applied['committed-send'].stage, 'resume_sent');
});

test('export without arguments is pure; __proto__ ID and arbitrary JSON fields survive roundtrip', () => {
  const f = fixture('proto');
  const ledger = JSON.parse('{"applied":{"__proto__":{"company":"原公司","stage":"greeted","at":"t","source":"legacy","nested":{"a":1},"resumeSentAt":"r"}},"conversations":{"x":1}}');
  putLedger(f.ledgerPath, ledger);
  openDb(f.dbPath);
  const before = fs.readFileSync(f.ledgerPath, 'utf8');
  const snapshot = exportJson();
  assert.equal(fs.readFileSync(f.ledgerPath, 'utf8'), before);
  assert.equal(Object.keys(snapshot.applied).length, 1);
  assert.equal(snapshot.applied.__proto__.company, '原公司');
  assert.equal(JSON.parse(JSON.stringify(snapshot)).applied.__proto__.source, 'legacy');
  assert.deepEqual(snapshot.applied.__proto__.nested, { a: 1 });
  assert.equal(hasResumeSent('__proto__'), true);
});

test('old empty/nonempty unconstrained four-table DB upgrades while preserving manual records', () => {
  const f = fixture('old-schema');
  const legacy = new DatabaseSync(f.dbPath);
  legacy.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, jobName TEXT, company TEXT, address TEXT, city TEXT, salary TEXT, jd TEXT, experienceName TEXT, degreeName TEXT, first_seen_at TEXT, last_seen_at TEXT);
    CREATE TABLE applications (jobId TEXT PRIMARY KEY, stage TEXT, applied_at TEXT, updated_at TEXT, note TEXT);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, jobId TEXT, type TEXT, message TEXT, at TEXT);
    CREATE TABLE replies (id INTEGER PRIMARY KEY AUTOINCREMENT, jobId TEXT, hr_name TEXT, content TEXT, received_at TEXT, handled INTEGER);
    INSERT INTO jobs VALUES ('manual','岗位','手改公司','手改地址','深圳','20K','JD','','','first','last');
    INSERT INTO applications VALUES ('manual','offer','original','changed','note');
    INSERT INTO events (jobId,type,message,at) VALUES ('manual','stage_changed','old event','old');
    INSERT INTO replies (jobId,hr_name,content,received_at,handled) VALUES ('manual','HR','旧回复','old',1);`);
  legacy.close();
  putLedger(f.ledgerPath, { applied: { manual: { company: '不应覆盖', stage: 'greeted', at: 'wrong' }, imported: { company: '原始', stage: 'greeted', at: 'import' } } });
  const database = openDb(f.dbPath);
  assert.equal(getStats().total, 2);
  assert.equal(getApplication('manual').job.company, '手改公司');
  assert.equal(getApplication('manual').application.stage, 'offer');
  assert.equal(getApplication('manual').application.applied_at, 'original');
  assert.equal(getApplication('manual').events[0].message, 'old event');
  assert.equal(hasResumeSent('manual'), true);
  assert.ok(database.prepare('PRAGMA foreign_key_list(replies)').all().length);
  assert.throws(() => database.exec("UPDATE replies SET handled=7"), /CHECK/);
  assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
});

test('environment-selected default DB runs only inside mkdtemp (separate process)', () => {
  const f = fixture('child-default');
  const moduleUrl = new URL('../scripts/db.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const m = await import(${JSON.stringify(moduleUrl)});
    m.openDb(); m.recordApplication('isolated-default','greeted'); m.closeDb();
    console.log(m.DATA_DIR);
  `], { env: { ...process.env, BOSS_APPLY_DATA_DIR: f.dir }, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.ok(child.stdout.includes(f.dir));
  assert.ok(fs.existsSync(f.dbPath));
  assert.equal(JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8')).applied['isolated-default'].stage, 'greeted');
});
