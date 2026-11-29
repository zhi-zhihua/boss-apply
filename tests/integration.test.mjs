import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DB_URL = pathToFileURL(join(ROOT, 'scripts/db.mjs')).href;
const REPLY_URL = pathToFileURL(join(ROOT, 'scripts/reply.mjs')).href;
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'boss-apply-integration-'));
  const home = join(root, 'fake-home');
  const data = join(root, 'data');
  mkdirSync(join(home, '.boss-apply'), { recursive: true });
  mkdirSync(data);
  const sentinel = join(home, '.boss-apply', 'ledger.json');
  writeFileSync(sentinel, '{"applied":{"do-not-touch":{"company":"虚构默认公司"}}}\n');
  // 所有浏览器/CDP导出被加载器替换为抛错函数，回归也不可能启动Edge或联网。
  const guard = join(root, 'no-browser-loader.mjs');
  writeFileSync(guard, `export async function resolve(s,c,next) {
    if (s === './session.mjs' || s === './cdp.mjs') {
      const names = ['ensureEdge','connectCDP','evaluate','gotoPage','clickAt','insertText','pressEnter','checkLogin','sleep','rand','uploadFiles'];
      return { url:'data:text/javascript,' + encodeURIComponent(names.map(n=>'export function '+n+'(){throw new Error("BROWSER_FORBIDDEN")}').join(';')), shortCircuit:true };
    }
    return next(s,c);
  }`);
  const env = { ...process.env, HOME: home, USERPROFILE: home, BOSS_APPLY_DATA_DIR: data };
  t.after(() => {
    assert.equal(readFileSync(sentinel, 'utf8'), '{"applied":{"do-not-touch":{"company":"虚构默认公司"}}}\n', '隔离操作不得改默认目录');
    assert.equal(existsSync(join(home, '.boss-apply', 'boss.db')), false);
    // 删除前核对绝对目标仅为本测试创建的临时根目录。
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('boss-apply-integration-'));
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, data, env, guard };
}
function run(f, args, expected = 0) {
  const result = spawnSync(process.execPath, args, { cwd: ROOT, env: f.env, encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.status, expected, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  assert.ok(!result.stderr.includes('BROWSER_FORBIDDEN'), result.stderr);
  return result.stdout;
}
function cli(f, args, status = 0) { return run(f, ['scripts/ledger.mjs', ...args], status); }
function code(f, source) { return run(f, ['--input-type=module', '-e', source]); }
// Windows 下 --experimental-loader 必须是文件 URL，裸路径会报 ERR_UNSUPPORTED_ESM_URL_SCHEME。
function loaderArg(f) { return ['--experimental-loader', pathToFileURL(f.guard).href]; }
function check(f, input, args = []) {
  return JSON.parse(run(f, [...loaderArg(f), 'scripts/apply.mjs', '--ledger-check', '--input', input, ...args]));
}

 test('CLI env隔离：增改查、完整JD、关键词、拒绝无yes删除与保留历史', t => {
  const f = fixture(t);
  const jd = '虚构岗位长描述\n' + '合成验收字段'.repeat(80) + '\nJD完整结尾';
  cli(f, ['init']);
  cli(f, ['add', 'fictional-1', '--jobName', '虚构分析岗', '--company', '虚构甲公司', '--city', '长沙', '--address', '虚构地址甲', '--salary', '1-2K', '--jd', jd, '--experienceName', '不限', '--degreeName', '本科']);
  let shown = cli(f, ['show', 'fictional-1']);
  assert.ok(shown.includes(jd));
  assert.ok(shown.includes('虚构地址甲'));
  assert.ok(cli(f, ['list', '--keyword', '合成验收字段']).includes('fictional-1'));
  cli(f, ['update', 'fictional-1', '--company', '虚构乙公司', '--jobName', '虚构测试岗', '--address', '虚构地址乙', '--city', '广州', '--salary', '2-3K', '--jd', jd + '\n手改结尾', '--stage', 'interview', '--note', '人工备注']);
  shown = cli(f, ['show', 'fictional-1']);
  for (const value of ['虚构乙公司', '虚构测试岗', '虚构地址乙', '广州', '2-3K', '手改结尾', 'interview', '人工备注']) assert.ok(shown.includes(value), value);
  // 重复add不清空未提供字段、不重复application。
  cli(f, ['add', 'fictional-1', '--jobName', '虚构测试岗', '--company', '虚构乙公司', '--city', '广州']);
  assert.ok(cli(f, ['show', 'fictional-1']).includes('手改结尾'));
  assert.ok(cli(f, ['stats']).includes('投递总数：1'));
  cli(f, ['delete', 'fictional-1'], 1);
  assert.ok(cli(f, ['stats']).includes('投递总数：1'));
  cli(f, ['delete', 'fictional-1', '--yes']);
  assert.ok(cli(f, ['stats']).includes('投递总数：0'));
  shown = cli(f, ['show', 'fictional-1']);
  assert.ok(shown.includes('删除时间: 20'));
  assert.ok(!shown.includes('暂无 events 轨迹'));
});

test('全局--db前后/等号都隔离，export只在连接同目录', t => {
  const f = fixture(t);
  const db = join(f.root, 'explicit', 'custom.db');
  cli(f, ['--db', db, 'init']);
  cli(f, ['add', 'fictional-db', '--db=' + db, '--jobName', '虚构岗位', '--company', '虚构公司', '--city', '深圳']);
  cli(f, ['export', '--db', db]);
  assert.equal(Object.keys(JSON.parse(readFileSync(join(dirname(db), 'ledger.json'), 'utf8')).applied).length, 1);
  assert.equal(existsSync(join(f.data, 'boss.db')), false);
  assert.ok(cli(f, ['stats', '--db', db]).includes('投递总数：1'));
});

test('121条合成旧JSON首init保护迁移、重复import不覆盖手改、离线apply去重', t => {
  const f = fixture(t);
  const applied = {};
  for (let i = 0; i < 121; i++) applied['synthetic-' + i] = { company: '虚构公司' + i, jobName: '虚构岗位' + i, city: '长沙', at: '2025-01-01T00:00:00.000Z', stage: i === 120 ? 'uncertain' : 'greeted' };
  const legacy = JSON.stringify({ applied }, null, 2) + '\n';
  writeFileSync(join(f.data, 'ledger.json'), legacy);
  cli(f, ['init']);
  assert.ok(cli(f, ['stats']).includes('投递总数：121'));
  // 迁移备份与源文件同目录（ledger.json.backup-*.json），字节级一致。
  const backupName = readdirSync(f.data).find(name => name.startsWith('ledger.json.backup-') && name.endsWith('.json'));
  assert.ok(backupName, '迁移前必须生成备份文件');
  assert.equal(readFileSync(join(f.data, backupName), 'utf8'), legacy);
  cli(f, ['update', 'synthetic-0', '--company', '人工虚构修正公司', '--address', '人工虚构地址', '--note', '人工不覆盖']);
  const external = join(f.root, 'legacy.json');
  writeFileSync(external, legacy);
  cli(f, ['import', '--source', external]);
  const show = cli(f, ['show', 'synthetic-0']);
  assert.ok(show.includes('人工虚构修正公司'));
  assert.ok(show.includes('人工虚构地址'));
  assert.ok(show.includes('人工不覆盖'));
  const jobs = Object.entries(applied).map(([jobId, job]) => ({ jobId, ...job }));
  jobs.push({ jobId: 'fictional-new-company-job', company: '虚构公司1', jobName: '同公司虚构新岗' });
  const input = join(f.root, 'jobs.json');
  writeFileSync(input, JSON.stringify(jobs));
  const beforeSnapshot = readFileSync(join(f.data, 'ledger.json'), 'utf8');
  const beforeDetail = code(f, `import * as db from ${JSON.stringify(DB_URL)}; db.openDb(); console.log(JSON.stringify(db.getApplication('synthetic-120'))); db.closeDb();`);
  let result = check(f, input);
  assert.deepEqual(result.summary, { 'skipped-ledger': 120, 'skipped-uncertain': 1, 'skipped-company': 1 });
  result = check(f, input, ['--retry-uncertain']);
  assert.deepEqual(result.summary, { 'skipped-ledger': 120, eligible: 1, 'skipped-company': 1 });
  assert.equal(readFileSync(join(f.data, 'ledger.json'), 'utf8'), beforeSnapshot);
  assert.equal(existsSync(join(f.data, 'out', 'apply-results.json')), false);
  assert.equal(code(f, `import * as db from ${JSON.stringify(DB_URL)}; db.openDb(); console.log(JSON.stringify(db.getApplication('synthetic-120'))); db.closeDb();`), beforeDetail);
  cli(f, ['export']);
  assert.equal(Object.keys(JSON.parse(readFileSync(join(f.data, 'ledger.json'), 'utf8')).applied).length, 121);
});

test('pending发送证据跨轮读取：apply重试开关不能绕过、reply未知stub不重发', t => {
  const f = fixture(t);
  cli(f, ['init']);
  mkdirSync(join(f.data, 'out'));
  const rows = [
    { jobId: 'pending-job', job: { company: '虚构待核验公司', jobName: '虚构待核验岗' }, status: 'uncertain', stage: 'uncertain', at: '2025-01-02T00:00:00.000Z', error: '合成写库故障' },
    { jobId: 'chat:虚构HR:虚构会话岗位', job: { company: '虚构HR', jobName: '虚构会话岗位' }, status: 'sent', stage: 'resume_sent', at: '2025-01-02T00:00:00.000Z', error: '合成写库故障' },
  ];
  writeFileSync(join(f.data, 'out', 'pending-ledger.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const input = join(f.root, 'pending-input.json');
  writeFileSync(input, JSON.stringify([{ jobId: 'pending-job', company: '虚构待核验公司' }]));
  assert.equal(check(f, input, ['--retry-uncertain']).results[0].status, 'skipped-pending');
  const reply = run(f, [...loaderArg(f), '--input-type=module', '-e', `import * as db from ${JSON.stringify(DB_URL)}; import { loadLedger,resumeWasSent } from ${JSON.stringify(REPLY_URL)}; db.openDb(); const l=loadLedger(); console.log(resumeWasSent('chat:虚构HR:虚构会话岗位',l.applied['chat:虚构HR:虚构会话岗位'])); db.closeDb();`]);
  assert.equal(reply.trim(), 'true');
  assert.ok(cli(f, ['stats']).includes('投递总数：0'), 'pending不应偷偷写入台账');
});

test('reply累计简历证据：后续阶段/回复/软删除不会导致再次发附件', t => {
  const f = fixture(t);
  const output = run(f, [...loaderArg(f), '--input-type=module', '-e', `
    import * as db from ${JSON.stringify(DB_URL)};
    import {loadLedger,resumeWasSent} from ${JSON.stringify(REPLY_URL)};
    db.openDb();
    db.recordApplication('fictional-resume','resume_sent','合成已发',{job:{jobName:'虚构岗位',company:'虚构公司'}});
    db.setStage('fictional-resume','interview','合成推进'); db.addReply('fictional-resume','虚构HR','合成回复');
    const l=loadLedger();
    console.log(JSON.stringify({stage:l.applied['fictional-resume'].stage,resumeAt:l.applied['fictional-resume'].resumeAt,sent:resumeWasSent('fictional-resume',l.applied['fictional-resume'])}));
    db.removeApplication('fictional-resume'); console.log(db.hasResumeSent('fictional-resume')); db.closeDb();
  `]);
  const [json, deletedProof] = output.trim().split('\n');
  const result = JSON.parse(json);
  assert.equal(result.stage, 'interview');
  assert.ok(result.resumeAt);
  assert.equal(result.sent, true);
  assert.equal(deletedProof, 'true');
});

test('损坏旧JSON/恢复保护标记在apply/reply浏览器前失败', t => {
  const f = fixture(t);
  const input = join(f.root, 'empty.json');
  writeFileSync(input, '[]');
  writeFileSync(join(f.data, 'ledger.json'), 'not-json');
  run(f, [...loaderArg(f), 'scripts/apply.mjs', '--ledger-check', '--input', input], 1);
  run(f, [...loaderArg(f), 'scripts/apply.mjs', '--input', input], 1);
  run(f, [...loaderArg(f), 'scripts/reply.mjs', '--once'], 1);
  assert.equal(readFileSync(join(f.data, 'ledger.json'), 'utf8'), 'not-json');
  writeFileSync(join(f.data, 'ledger-recovery-required.json'), '{"reason":"合成恢复待核验"}');
  cli(f, ['init'], 1);
  assert.equal(readFileSync(join(f.data, 'ledger.json'), 'utf8'), 'not-json');
});
