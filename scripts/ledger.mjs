#!/usr/bin/env node
/**
 * BOSS 直聘投递台账命令行工具。
 * 数据库读写统一交给 db.mjs，本文件只负责参数解析和中文展示。
 */
import { dirname, join, resolve } from 'node:path';
import {
  openDb,
  upsertJob,
  recordApplication,
  getApplication,
  listApplications,
  removeApplication,
  addReply,
  getStats,
  exportJson,
  importFromLedger,
  closeDb,
  DB_PATH,
  LEDGER_PATH,
} from './db.mjs';

let activeLedgerPath = LEDGER_PATH;
const JOB_FIELDS = ['jobName', 'company', 'address', 'city', 'salary', 'jd', 'experienceName', 'degreeName'];

const STAGES = new Set([
  'greeted',
  'uncertain',
  'resume_sent',
  'replied',
  'interview',
  'offer',
  'rejected',
  'withdrawn',
]);

const USAGE = `BOSS 直聘投递台账

用法：
  node ledger.mjs [--db <path>] init
  node ledger.mjs import [--source <ledger.json>]
  node ledger.mjs list [--stage X] [--company X] [--city X] [--keyword X] [--limit N]
  node ledger.mjs show <jobId>
  node ledger.mjs add <jobId> --jobName X --company X --city X [--address X] [--salary X] [--jd X] [--experienceName X] [--degreeName X] [--stage X] [--note X]
  node ledger.mjs update <jobId> [岗位字段同add] [--stage X] [--note X]
  node ledger.mjs delete <jobId> --yes
  node ledger.mjs stats
  node ledger.mjs export
  node ledger.mjs reply <jobId> --hr X --content X

全局 --db 可放在子命令前后；或设置 BOSS_APPLY_DATA_DIR 隔离数据目录。
SQLite 为唯一权威，JSON 仅快照。首次打开自动备份并迁移旧JSON；重复import不覆盖DB手改。
删除需 --yes，保留历史事件，但会影响apply的岗位/公司去重；请先人工核实。

阶段（stage）可选值：
  greeted / uncertain / resume_sent / replied / interview / offer / rejected / withdrawn`;

class CliError extends Error {}

/** 读取 --key value 或 --key=value，并保留非选项的位置参数。 */
function parseArgs(tokens) {
  const options = {};
  const positional = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }

    const equalAt = token.indexOf('=');
    const key = token.slice(2, equalAt === -1 ? undefined : equalAt);
    if (!key) throw new CliError('无法识别空选项，请检查命令格式。');

    let value;
    if (key === 'yes') {
      if (equalAt !== -1) throw new CliError('--yes 不接受值，请显式使用 --yes。');
      value = true;
    } else if (equalAt !== -1) {
      value = token.slice(equalAt + 1);
    } else {
      if (i + 1 >= tokens.length || tokens[i + 1].startsWith('--')) throw new CliError(`选项 --${key} 缺少值。`);
      i += 1;
      value = tokens[i];
    }
    if (Object.hasOwn(options, key)) throw new CliError(`选项 --${key} 重复，请只填写一次。`);
    options[key] = value;
  }

  return { options, positional };
}

function assertAllowedOptions(options, allowed) {
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) throw new CliError(`当前子命令不支持选项 --${key}。`);
  }
}

function requiredOption(options, key) {
  const value = options[key]?.trim();
  if (!value) throw new CliError(`缺少必填选项 --${key}，且其值不能为空。`);
  return value;
}

function requiredJobId(positional) {
  const jobId = positional[0]?.trim();
  if (!jobId) throw new CliError('缺少 jobId，请提供要操作的岗位 ID。');
  if (positional.length > 1) throw new CliError(`存在多余的位置参数：${positional.slice(1).join(' ')}`);
  return jobId;
}

function optionalStage(options) {
  const stage = options.stage?.trim();
  if (stage && !STAGES.has(stage)) {
    throw new CliError(`无效阶段“${stage}”。可选值：${[...STAGES].join(' / ')}`);
  }
  return stage || undefined;
}

function optionalLimit(options) {
  if (options.limit === undefined) return undefined;
  const raw = options.limit.trim();
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || !Number.isSafeInteger(Number(raw))) {
    throw new CliError('--limit 必须是大于 0 的整数。');
  }
  return Number(raw);
}

function clean(value) {
  if (value === null || value === undefined || value === '') return '-';
  return String(value).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim() || '-';
}

/** 计算终端显示宽度：中文及全角符号占两列，组合字符不占列。 */
function displayWidth(value) {
  let width = 0;
  for (const char of String(value)) {
    if (/\p{Mark}/u.test(char)) continue;
    const code = char.codePointAt(0);
    const fullWidth = code >= 0x1100 && (
      code <= 0x115f || code === 0x2329 || code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff) ||
      (code >= 0x20000 && code <= 0x3fffd)
    );
    width += fullWidth ? 2 : 1;
  }
  return width;
}

function truncate(value, maxWidth) {
  const text = clean(value);
  if (displayWidth(text) <= maxWidth) return text;
  let result = '';
  let width = 0;
  for (const char of text) {
    const charWidth = displayWidth(char);
    if (width + charWidth > maxWidth - 1) break;
    result += char;
    width += charWidth;
  }
  return `${result}…`;
}

function pad(value, width) {
  const text = String(value);
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)));
}

/** 中文等宽表格；限制列宽，避免超长 JD 或备注撑破终端。 */
function printTable(headers, rows, maxWidths = []) {
  const safeRows = rows.map((row) => row.map(clean));
  const widths = headers.map((header, index) => {
    const contentWidth = Math.max(
      displayWidth(header),
      ...safeRows.map((row) => displayWidth(row[index] ?? '-')),
    );
    return maxWidths[index] ? Math.min(contentWidth, maxWidths[index]) : contentWidth;
  });
  const line = (row) => row.map((cell, index) => pad(truncate(cell, widths[index]), widths[index])).join('  ');
  console.log(line(headers));
  console.log(widths.map((width) => '─'.repeat(width)).join('  '));
  for (const row of safeRows) console.log(line(row));
}

function formatTime(value) {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return clean(value);
  const two = (number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} `
    + `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

function asRows(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return [];
  return value.rows || value.items || value.applications || [];
}

/** 兼容聚合返回和直接返回 application 两种结构，但不自行访问数据库。 */
function applicationOf(detail) {
  if (!detail) return null;
  if (detail.application !== undefined) return detail.application;
  if (detail.applications !== undefined && !Array.isArray(detail.applications)) return detail.applications;
  return detail;
}

function jobOf(detail) {
  if (!detail) return {};
  return detail.job || detail.jobs || detail.jobProfile || detail;
}

function eventsOf(detail) {
  if (!detail) return [];
  return detail.events || detail.application?.events || [];
}

function repliesOf(detail) {
  if (!detail) return [];
  return detail.replies || detail.application?.replies || [];
}

function printKeyValues(title, entries) {
  console.log(`\n【${title}】`);
  // show 是完整详情而非摘要：保留JD/备注的全部字符与换行。
  for (const [label, value] of entries) console.log(`${label}: ${value === null || value === undefined || value === '' ? '-' : String(value)}`);
}

function commandInit() {
  // openDb 已保护并完成首次旧JSON自动迁移；已初始化DB不会再次自动导入快照。
  console.log(`初始化完成：数据表已就绪，当前投递 ${getStats().total} 条；首次旧JSON已备份并迁移（如存在）。`);
}

function commandImport(options) {
  const result = importFromLedger(options.source);
  if (typeof result === 'number') {
    console.log(`迁移完成：本次迁移 ${result} 条；重复迁移不会增加重复记录。`);
    return;
  }
  if (result && typeof result === 'object') {
    const imported = result.imported ?? result.migrated ?? result.count ?? result.inserted ?? result.total;
    const skipped = result.skipped ?? result.duplicates;
    const total = result.total;
    console.log(`迁移完成：本次迁移 ${imported ?? 0} 条，跳过 ${skipped ?? 0} 条，当前共 ${total ?? 0} 条；重复迁移不会覆盖已有档案/投递或重复事件。`);
    if (result.backupPath) console.log(`旧JSON备份：${result.backupPath}`);
    return;
  }
  console.log('迁移完成；重复迁移不会增加重复记录。');
}

function commandList(options) {
  assertAllowedOptions(options, ['stage', 'company', 'city', 'keyword', 'limit']);
  const stage = optionalStage(options);
  const limit = optionalLimit(options);
  const filter = {};
  if (stage) filter.stage = stage;
  if (options.company?.trim()) filter.company = options.company.trim();
  if (options.city?.trim()) filter.city = options.city.trim();
  if (options.keyword?.trim()) filter.keyword = options.keyword.trim();

  // limit 不属于 db.mjs 的过滤契约，因此在 CLI 层截取。
  const rows = asRows(listApplications(filter));
  const visible = limit === undefined ? rows : rows.slice(0, limit);
  console.log(`投递台账：共 ${visible.length} 条${limit !== undefined && rows.length > visible.length ? `（未截取前 ${rows.length} 条）` : ''}`);
  if (!visible.length) {
    console.log('暂无符合条件的投递记录。');
    return;
  }
  printTable(
    ['jobId', '公司', '岗位', '城市', 'stage', '时间'],
    visible.map((row) => [
      row.jobId ?? row.id,
      row.company,
      row.jobName,
      row.city,
      row.stage,
      formatTime(row.updated_at || row.applied_at || row.last_seen_at),
    ]),
    [24, 24, 30, 12, 14, 19],
  );
}

function commandShow(jobId) {
  const detail = getApplication(jobId);
  if (!detail) throw new CliError(`未找到 jobId 为“${jobId}”的岗位或投递记录。`);
  const job = jobOf(detail);
  const application = applicationOf(detail);
  const events = eventsOf(detail);
  const replies = repliesOf(detail);

  console.log(`岗位档案：${jobId}`);
  printKeyValues('岗位信息', [
    ['jobId', job.jobId ?? job.id ?? jobId],
    ['岗位', job.jobName],
    ['公司', job.company],
    ['地址', job.address],
    ['城市', job.city],
    ['薪资', job.salary],
    ['经验要求', job.experienceName],
    ['学历要求', job.degreeName],
    ['首次发现', formatTime(job.first_seen_at)],
    ['最近发现', formatTime(job.last_seen_at)],
    ['岗位描述（JD）', job.jd],
  ]);

  printKeyValues('投递记录', application ? [
    ['jobId', application.jobId ?? jobId],
    ['阶段', application.stage],
    ['投递时间', formatTime(application.applied_at)],
    ['更新时间', formatTime(application.updated_at)],
    ['删除时间', formatTime(application.deleted_at)],
    ['累计简历发送时间', formatTime(application.resume_sent_at)],
    ['备注', application.note],
  ] : [['状态', '暂无投递记录']]);

  console.log('\n【events 轨迹】');
  if (events.length) {
    printTable(
      ['序号', '时间', '类型', '内容'],
      events.map((event, index) => [event.id ?? index + 1, formatTime(event.at), event.type, event.message]),
      [8, 19, 18, 80],
    );
  } else {
    console.log('暂无 events 轨迹。');
  }

  console.log('\n【HR replies】');
  if (replies.length) {
    printTable(
      ['序号', '时间', 'HR', '内容', '已回发简历'],
      replies.map((reply, index) => [
        reply.id ?? index + 1,
        formatTime(reply.received_at),
        reply.hr_name,
        reply.content,
        reply.handled ? '是' : '否',
      ]),
      [8, 19, 18, 70, 12],
    );
  } else {
    console.log('暂无 HR 回复。');
  }
}

function commandAdd(jobId, options) {
  assertAllowedOptions(options, [...JOB_FIELDS, 'stage', 'note']);
  const stage = optionalStage(options);
  for (const key of ['jobName', 'company', 'city']) requiredOption(options, key);
  const job = { jobId };
  for (const key of JOB_FIELDS) if (options[key] !== undefined) job[key] = options[key];
  const previous = applicationOf(getApplication(jobId));
  if (!previous || previous.deleted_at || stage || options.note !== undefined) {
    recordApplication(jobId, stage || previous?.stage || 'greeted', options.note ?? previous?.note ?? '', { job });
  } else {
    // 重复add保留未填写的档案字段和投递/事件，档案partial更新由DB负责。
    upsertJob(job);
  }
  console.log(`${previous && !previous.deleted_at ? '已幂等更新' : '已新增岗位并记录投递'}：${jobId}（stage=${stage || previous?.stage || 'greeted'}）。`);
}

function commandUpdate(jobId, options) {
  assertAllowedOptions(options, [...JOB_FIELDS, 'stage', 'note']);
  const stage = optionalStage(options);
  if (!Object.keys(options).length) throw new CliError('update 至少需要一个岗位字段、--stage 或 --note。');
  const previous = applicationOf(getApplication(jobId));
  if (!previous || previous.deleted_at) throw new CliError(`未找到有效投递记录“${jobId}”，请先使用 add。`);
  const job = { jobId };
  for (const key of JOB_FIELDS) if (options[key] !== undefined) job[key] = options[key];
  // 空字段/备注表示主动清空；未传字段保留，档案+应用+事件原子提交。
  recordApplication(jobId, stage || previous.stage, options.note ?? previous.note ?? '', { job });
  console.log(`已更新投递记录：${jobId}（stage=${stage || previous.stage}）。`);
}

function commandDelete(jobId, options) {
  console.warn('警告：删除会影响岗位/公司投递去重；保留历史事件与累计简历证据，请先人工核实。');
  if (options.yes !== true) throw new CliError('拒绝删除：必须显式提供 --yes；未修改台账。');
  const before = getApplication(jobId);
  if (!applicationOf(before)) {
    console.log(`未找到 jobId 为“${jobId}”的投递记录，无需删除。`);
    return;
  }
  removeApplication(jobId, { keepEvents: true });
  console.log(`已软删除投递记录：${jobId}，历史事件保留。`);
}

function distributionEntries(value, nameKey) {
  if (!value) return [];
  if (!Array.isArray(value)) return Object.entries(value).map(([name, count]) => [name || '未填写', count]);
  return value.map((row) => {
    if (Array.isArray(row)) return [row[0] || '未填写', row[1]];
    const name = row[nameKey] ?? row.name ?? row.key ?? '未填写';
    const count = row.count ?? row.total ?? row.value ?? row.n ?? 0;
    return [name || '未填写', count];
  });
}

function printDistribution(title, nameHeader, value, nameKey) {
  const entries = distributionEntries(value, nameKey);
  console.log(`\n【${title}】`);
  if (!entries.length) {
    console.log('暂无数据。');
    return;
  }
  printTable([nameHeader, '数量'], entries, [36, 12]);
}

function commandStats() {
  const stats = getStats() || {};
  console.log(`投递总数：${stats.total ?? 0}`);
  printDistribution('按阶段分布', '阶段', stats.byStage, 'stage');
  printDistribution('按城市分布', '城市', stats.byCity, 'city');
  printDistribution('按公司分布', '公司', stats.byCompany, 'company');
}

function commandExport() {
  if (!activeLedgerPath) throw new CliError('内存数据库没有同目录快照目标，请使用 --db 文件路径。');
  const result = exportJson(activeLedgerPath);
  if (typeof result === 'string') {
    console.log(`JSON 快照已导出：${result}`);
  } else if (result && typeof result === 'object') {
    const target = result.outPath ?? result.path ?? result.file;
    console.log(`JSON 快照已导出：${target || activeLedgerPath}`);
  } else {
    console.log('JSON 快照已导出。');
  }
}

function commandReply(jobId, options) {
  assertAllowedOptions(options, ['hr', 'content']);
  const hrName = requiredOption(options, 'hr');
  const content = requiredOption(options, 'content');
  if (!applicationOf(getApplication(jobId))) {
    throw new CliError(`未找到 jobId 为“${jobId}”的投递记录，请先使用 add。`);
  }
  addReply(jobId, hrName, content);
  console.log(`已记录 HR 回复：${jobId}（HR=${hrName}），阶段已转为 replied。`);
}

function run(command, positional, options) {
  switch (command) {
    case 'init':
      if (positional.length) throw new CliError('init 不接受位置参数。');
      assertAllowedOptions(options, []);
      commandInit();
      break;
    case 'import':
      if (positional.length) throw new CliError('import 不接受位置参数。');
      assertAllowedOptions(options, ['source']);
      commandImport(options);
      break;
    case 'list':
      if (positional.length) throw new CliError('list 不接受位置参数。');
      commandList(options);
      break;
    case 'show':
      assertAllowedOptions(options, []);
      commandShow(requiredJobId(positional));
      break;
    case 'add':
      commandAdd(requiredJobId(positional), options);
      break;
    case 'update':
      commandUpdate(requiredJobId(positional), options);
      break;
    case 'delete':
      assertAllowedOptions(options, ['yes']);
      commandDelete(requiredJobId(positional), options);
      break;
    case 'stats':
      if (positional.length) throw new CliError('stats 不接受位置参数。');
      assertAllowedOptions(options, []);
      commandStats();
      break;
    case 'export':
      if (positional.length) throw new CliError('export 不接受位置参数。');
      assertAllowedOptions(options, []);
      commandExport();
      break;
    case 'reply':
      commandReply(requiredJobId(positional), options);
      break;
    default:
      throw new CliError(`未知子命令“${command}”。`);
  }
}

const tokens = process.argv.slice(2);
if (!tokens.length || tokens.includes('--help') || tokens.includes('-h') || tokens[0] === 'help') {
  console.log(USAGE);
} else {
  let dbOpened = false;
  let exitCode = 0;
  try {
    const { options, positional } = parseArgs(tokens);
    const command = positional.shift();
    if (!command) throw new CliError('缺少子命令。');
    const dbPath = options.db === undefined ? DB_PATH : requiredOption(options, 'db');
    delete options.db;
    activeLedgerPath = dbPath === ':memory:' ? null : join(dirname(resolve(dbPath)), 'ledger.json');
    openDb(dbPath);
    dbOpened = true;
    run(command, positional, options);
  } catch (error) {
    exitCode = 1;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`错误：${message}`);
    if (error instanceof CliError) console.error(`\n${USAGE}`);
  } finally {
    if (dbOpened) {
      try {
        closeDb();
      } catch (error) {
        exitCode = 1;
        console.error(`关闭数据库时出错：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  process.exitCode = exitCode;
}
