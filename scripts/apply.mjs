#!/usr/bin/env node
/**
 * BOSS 直聘批量打招呼 + 按 JD 发送自我介绍。
 * 仅通过 cdp.mjs 操作浏览器，不自行实现 CDP，也不使用第三方依赖。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  connectCDP,
  evaluate,
  gotoPage,
  clickAt,
  insertText,
  pressEnter,
  checkLogin,
  sleep,
  rand,
} from './cdp.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(homedir(), '.boss-apply');
// 个人画像优先读数据目录（用户可改），不存在再回退代码目录模板。
const PROFILE_PATH = existsSync(join(DATA_DIR, 'profile.json'))
  ? join(DATA_DIR, 'profile.json')
  : resolve(SCRIPT_DIR, '../assets/profile.json');
const LEDGER_PATH = join(DATA_DIR, 'ledger.json');
const RESULTS_PATH = join(DATA_DIR, 'out', 'apply-results.json');
const CHAT_URL = 'https://www.zhipin.com/web/geek/chat';

/** 中文日志，便于逐岗追踪。 */
const log = (message) => console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${message}`);

/** 解析命令行；--start 是从 0 开始的数组下标，--limit 限制本次读取的岗位数。 */
function parseArgs(argv) {
  const options = { input: '', limit: Infinity, start: 0, dry: false, port: 9222 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry') {
      options.dry = true;
      continue;
    }
    const values = { '--input': 'input', '--limit': 'limit', '--start': 'start', '--port': 'port' };
    const key = values[arg];
    if (!key) throw new Error(`未知参数：${arg}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`参数 ${arg} 缺少值`);
    options[key] = key === 'input' ? value : Number(value);
  }
  if (!options.input) throw new Error('用法：node apply.mjs --input <out.json> [--limit N] [--start N] [--dry] [--port 9222]');
  if (!Number.isInteger(options.start) || options.start < 0) throw new Error('--start 必须是非负整数（从 0 开始）');
  if (!(options.limit === Infinity || (Number.isInteger(options.limit) && options.limit >= 0))) {
    throw new Error('--limit 必须是非负整数');
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error('--port 必须是有效端口');
  return options;
}

async function readJson(path, label) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new Error(`读取${label}失败（${path}）：${error.message}`);
  }
}

async function readLedger() {
  try {
    const ledger = JSON.parse(await readFile(LEDGER_PATH, 'utf8'));
    if (!ledger.applied || typeof ledger.applied !== 'object' || Array.isArray(ledger.applied)) ledger.applied = {};
    return ledger;
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`读取台账失败：${error.message}`);
    return { applied: {} };
  }
}

/** 将数组按 Unicode 码点截断，避免截断 emoji 等代理对字符。 */
function truncate(text, maxLength) {
  const chars = Array.from(String(text));
  return chars.length <= maxLength ? chars.join('') : `${chars.slice(0, Math.max(0, maxLength - 1)).join('')}…`;
}

/**
 * 生成一条消息中的两段文案。
 * 第一段固定为简短招呼（按岗位名变化）。
 * 第二段自我介绍优先使用 job.introduction（由 agent 按该岗位 JD 逐岗定制写入），
 * 这样每个岗位的自我介绍都真正贴合 JD，而不是千篇一律的拼接。
 * 仅当该岗未提供 introduction 时，才退回按 JD 关键词匹配 highlights 的兜底拼接。
 */
function buildMessage(job, profile) {
  const jobName = String(job.jobName || '招聘岗位');
  // 招呼语从画像派生教育背景，不写死任何真实姓名/学校，换候选人只需改 profile。
  const eduShort = String(profile.education || '应届毕业生').split('（')[0].trim();
  const greeting = `您好，我对贵司的${jobName}岗位很感兴趣，我是${eduShort}，有质量管控与供应链相关实习经历，方便进一步沟通吗？`;

  const maxLength = Number.isInteger(profile.greetingMaxLen) && profile.greetingMaxLen > 0 ? profile.greetingMaxLen : 200;

  // 优先：使用外部（agent）按 JD 定制的自我介绍。
  if (typeof job.introduction === 'string' && job.introduction.trim()) {
    const introduction = truncate(job.introduction.trim(), maxLength);
    return { greeting, introduction, message: `${greeting}\n${introduction}`, matchedCount: -1, custom: true };
  }

  // 兜底：按 JD/jobName 命中 highlights.keys 拼接（无定制文案时使用）。
  const searchable = `${job.jd || ''}${jobName}`.toLocaleLowerCase('zh-CN');
  const highlights = Array.isArray(profile.highlights) ? profile.highlights : [];
  const matched = [];
  for (const item of highlights) {
    const keys = Array.isArray(item?.keys) ? item.keys : [];
    if (item?.text && keys.some((key) => key && searchable.includes(String(key).toLocaleLowerCase('zh-CN')))) {
      matched.push(String(item.text).replace(/[。；;\s]+$/u, ''));
      if (matched.length === 2) break;
    }
  }
  const generic = String(profile.intro || '有质量管控、供应链及数据处理相关实践，做事严谨，重视协作与执行闭环')
    .replace(/[。；;\s]+$/u, '');
  const experiences = matched.length ? matched.join('；') : generic;
  const skills = Array.isArray(profile.skills) ? profile.skills.filter(Boolean).slice(0, 3).join('、') : '';
  const certs = Array.isArray(profile.certs) ? profile.certs.filter(Boolean).slice(0, 2).join('、') : '';
  const extras = [skills && `熟悉${skills}`, certs && `已取得${certs}`].filter(Boolean).join('，');
  let introduction = `简单介绍下自己：${profile.education || '2027届本科'}。${experiences}。`;
  if (extras) introduction += `${extras}。`;
  introduction = truncate(introduction, maxLength);
  return { greeting, introduction, message: `${greeting}\n${introduction}`, matchedCount: matched.length, custom: false };
}

/** 以下表达式均只读 DOM 或取元素矩形，不使用 el.click()、Debugger 或 isolated worlds。 */
const FIND_GREET_BUTTON = `(() => {
  for (const el of document.querySelectorAll('a,div,button')) {
    const text = (el.textContent || '').trim();
    if (text !== '立即沟通' && text !== '继续沟通') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 4 || rect.height <= 0) continue;
    return { text, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }
  return null;
})()`;

const FIND_INPUT = `(() => {
  const el = document.querySelector('div.chat-input[contenteditable="true"], .chat-input[contenteditable]');
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 4 || rect.height <= 0) return null;
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, length: (el.innerText || '').length };
})()`;

const INPUT_LENGTH = `(() => {
  const el = document.querySelector('div.chat-input[contenteditable="true"], .chat-input[contenteditable]');
  return el ? (el.innerText || '').length : -1;
})()`;

const FIND_NEW_JOB_CONFIRM = `(() => {
  const body = document.body ? document.body.innerText : '';
  if (!body.includes('是否就新职位') && !body.includes('更换沟通职位')) return null;
  for (const el of document.querySelectorAll('a,div,button')) {
    if ((el.textContent || '').trim() !== '沟通新职位') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 4 || rect.height <= 0) continue;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }
  return { found: false };
})()`;

/** 命中滑块、验证码或账号安全校验时立即中止整批，绝不尝试绕过。 */
async function assertNoSecurityCheck(send) {
  const result = await evaluate(send, `(() => {
    const body = document.body ? document.body.innerText : '';
    const terms = ['安全验证', '安全校验', '请完成验证', '拖动滑块', '滑动验证', '请输入验证码', '账号存在异常', '账户存在异常'];
    const term = terms.find((item) => body.includes(item));
    return term ? { hit: true, term, url: location.href } : { hit: false };
  })()`);
  if (result?.hit) {
    const error = new Error(`命中安全校验“${result.term}”，已立即停止；请人工检查并登录验证后再运行。页面：${result.url || '未知'}`);
    error.code = 'SECURITY_CHECK';
    throw error;
  }
}

// 更宽松的输入框定位：兼容 BOSS 改版后不同聊天框结构。
const FIND_INPUT_LOOSE = `(() => {
  const sels = ['div.chat-input[contenteditable="true"]','.chat-input[contenteditable]',
    '[contenteditable="true"]','textarea[class*="chat"]','[class*="chat-input"] [contenteditable]'];
  for (const s of sels) {
    const el = document.querySelector(s);
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 4 || r.height <= 0) continue;
    return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
  }
  return null;
})()`;

async function locateChatInput(send, job) {
  let input = await evaluate(send, FIND_INPUT) || await evaluate(send, FIND_INPUT_LOOSE);
  if (input) return input;

  // 点「立即沟通」后若未直接跳聊天页，进消息页定位会话。
  log('未找到聊天输入框，进入消息页定位该岗位会话');
  await gotoPage(send, CHAT_URL);
  await sleep(rand(1000, 1800));
  await assertNoSecurityCheck(send);
  input = await evaluate(send, FIND_INPUT) || await evaluate(send, FIND_INPUT_LOOSE);
  if (input) return input;

  const company = String(job?.company || '').trim();
  const jobName = String(job?.jobName || '').trim();
  // 会话定位策略（按可靠性排序）：
  //  1) 公司名/岗位名匹配；
  //  2) 会话时间是刚刚（HH:MM 等于当前时间）的最新会话——即刚点「立即沟通」建立的会话。
  const conversation = await evaluate(send, `(() => {
    const company = ${JSON.stringify(company)};
    const jobName = ${JSON.stringify(jobName)};
    const now = new Date();
    const hhmm = String(now.getHours()).padStart(2,'0') + ':' + String(now.getMinutes()).padStart(2,'0');
    const items = Array.from(document.querySelectorAll('.friend-content, [class*="friend-item"], [class*="chat-item"]'));
    const valid = items.filter(el => {
      const r = el.getBoundingClientRect();
      return r && r.width >= 40 && r.left <= 320 && r.top < window.innerHeight;
    });
    // 1) 名称匹配
    for (const el of valid) {
      const t = (el.innerText || el.textContent || '');
      if ((company && t.includes(company)) || (jobName && t.includes(jobName))) {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2), via:'name' };
      }
    }
    // 2) 时间等于当前分钟的最新会话（刚建立的沟通）
    for (const el of valid) {
      const t = (el.innerText || '');
      if (t.slice(0,5).includes(hhmm)) {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2), via:'fresh' };
      }
    }
    return null;
  })()`);
  if (!conversation) throw new Error('消息页找不到匹配该公司/岗位或刚建立的会话，为避免发错对象已跳过');
  log(`  定位会话 via=${conversation.via}`);
  await clickAt(send, conversation.x, conversation.y);
  await sleep(rand(1200, 2000));
  input = await evaluate(send, FIND_INPUT) || await evaluate(send, FIND_INPUT_LOOSE);
  if (!input) throw new Error('打开目标会话后仍未找到聊天输入框');
  return input;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { send, close } = await connectCDP(options.port);
  const summary = {};
  const records = [];
  let fatal = null;
  let processed = 0;
  let sentCount = 0;

  try {
    // 契约要求先检查登录态，未登录不读取岗位、不做任何后续动作。
    const login = await checkLogin(send);
    if (!login?.loggedIn) {
      console.error(`未登录 BOSS 直聘，已退出。当前页面：${login?.url || '未知'}`);
      process.exitCode = 1;
      return;
    }
    log('登录态检查通过');

    const [profile, source, ledger] = await Promise.all([
      readJson(PROFILE_PATH, '候选人画像'),
      readJson(resolve(options.input), '输入岗位 JSON'),
      readLedger(),
    ]);
    if (!Array.isArray(source)) throw new Error('输入 JSON 必须是 search.mjs 产出的岗位数组');
    const jobs = source.slice(options.start, options.limit === Infinity ? undefined : options.start + options.limit);
    const maxPerRun = Number(profile.pacing?.maxPerRun) > 0 ? Number(profile.pacing.maxPerRun) : 20;
    const gapMs = Array.isArray(profile.pacing?.gapMs) ? profile.pacing.gapMs : [8000, 14000];
    log(`本次读取 ${jobs.length} 个岗位，单轮最多处理 ${maxPerRun} 个${options.dry ? '（演练模式）' : ''}`);

    for (let index = 0; index < jobs.length; index += 1) {
      if (processed >= maxPerRun || sentCount >= maxPerRun) {
        log(`已达到 maxPerRun=${maxPerRun}，停止处理后续岗位`);
        break;
      }
      const job = jobs[index] || {};
      const jobId = String(job.jobId || '').trim();
      const jobName = String(job.jobName || '未命名岗位');
      if (!jobId) {
        log(`[${index + 1}/${jobs.length}] 缺少 jobId，跳过`);
        records.push({ jobId: '', jobName, status: 'invalid-job' });
        continue;
      }
      log(`[${index + 1}/${jobs.length}] ${jobName}｜${job.company || '未知公司'}｜${jobId}`);

      let status;
      let note = '';
      let copy = null;
      try {
        if (Object.hasOwn(ledger.applied, jobId)) {
          status = 'skipped-ledger';
          log('  已在投递台账，跳过');
        } else {
          await gotoPage(send, `https://www.zhipin.com/job_detail/${encodeURIComponent(jobId)}.html`);
          await sleep(rand(900, 1500));
          await assertNoSecurityCheck(send);
          const button = await evaluate(send, FIND_GREET_BUTTON);
          if (!button) {
            status = 'no-button';
            note = '未找到“立即沟通”或“继续沟通”按钮';
          } else {
            // “继续沟通”说明之前点过（可能只发了默认招呼、没发定制文案），
            // 台账没记 greeted 就继续补发定制自我介绍。
            if (button.text === '继续沟通') log('  检测到“继续沟通”（此前已发起，补发定制文案）');
            copy = buildMessage(job, profile);
            log(`  将点击“${button.text}” (${Math.round(button.x)}, ${Math.round(button.y)})；招呼 ${Array.from(copy.greeting).length} 字，自我介绍 ${Array.from(copy.introduction).length} 字，匹配经历 ${copy.matchedCount} 条`);
            if (options.dry) {
              status = 'dry';
              log(`  [演练] 不点击、不输入、不发送；完整文案共 ${Array.from(copy.message).length} 字`);
            } else {
              await clickAt(send, button.x, button.y);
              await sleep(rand(2000, 3000));
              await assertNoSecurityCheck(send);

              // 仅在出现新职位确认文案时处理弹窗；无确认按钮则不盲点其他元素。
              const confirm = await evaluate(send, FIND_NEW_JOB_CONFIRM);
              if (confirm?.x !== undefined) {
                log('  检测到新职位确认弹窗，点击“沟通新职位”');
                await clickAt(send, confirm.x, confirm.y);
                await sleep(rand(1000, 1800));
                await assertNoSecurityCheck(send);
              } else if (confirm?.found === false) {
                throw new Error('检测到新职位确认弹窗，但未找到“沟通新职位”按钮');
              }

              const input = await locateChatInput(send, job);
              await clickAt(send, input.x, input.y);
              await sleep(rand(300, 600));
              await insertText(send, copy.message);
              await sleep(rand(300, 600));
              const inputLength = await evaluate(send, INPUT_LENGTH);
              if (inputLength < 20) {
                status = 'input-failed';
                note = `输入后输入框 innerText 长度仅 ${inputLength}`;
              } else {
                await pressEnter(send);
                await sleep(rand(1800, 2800));
                // 只读聊天输入框：绝不查 body.innerText，避免左侧会话列表污染验证。
                const remainingLength = await evaluate(send, INPUT_LENGTH);
                status = remainingLength >= 0 && remainingLength < 10 ? 'sent' : 'uncertain';
                note = `发送后输入框 innerText 长度=${remainingLength}`;
                // 只有确认 sent 才写台账标 greeted；uncertain 不写台账，
                // 避免"实际没发出去却被标成已打招呼"导致后续 reply 误判或漏投。
                if (status === 'sent') {
                  ledger.applied[jobId] = {
                    jobName,
                    company: job.company || '',
                    city: job.city || '',
                    salary: job.salary ?? job.salaryDesc ?? '',
                    at: new Date().toISOString(),
                    stage: 'greeted',
                  };
                  await mkdir(DATA_DIR, { recursive: true });
                  await writeFile(LEDGER_PATH, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
                  log(`  台账已更新：${LEDGER_PATH}`);
                } else {
                  log('  ⚠️ 发送结果不确定，未写入台账（可人工核实后重跑该岗）');
                }
              }
            }
          }
        }
      } catch (error) {
        // 既识别带 code 的安全异常，也兜底识别 message 以 SECURITY_CHECK 开头的导航异常。
        if (error.code === 'SECURITY_CHECK' || /^SECURITY_CHECK/.test(error.message || '')) {
          error.code = 'SECURITY_CHECK';
          throw error;
        }
        status = 'error';
        note = error.message;
        console.error(`  岗位处理异常：${error.message}`);
      }

      if (!status) throw new Error(`岗位 ${jobId} 未产生处理状态`);
      processed += 1;
      if (status === 'sent' || status === 'uncertain') sentCount += 1;
      records.push({ jobId, jobName, company: job.company || '', status, note });
      log(`  状态：${status}${note ? `（${note}）` : ''}`);

      if (processed < maxPerRun && sentCount < maxPerRun && index < jobs.length - 1 && status !== 'skipped-ledger') {
        const gap = rand(Number(gapMs[0]) || 8000, Number(gapMs[1]) || 14000);
        log(`  间隔 ${Math.round(gap / 100) / 10} 秒后继续`);
        await sleep(gap);
      }
    }
  } catch (error) {
    fatal = { message: error.message, code: error.code || 'ERROR' };
    console.error(error.message);
    process.exitCode = error.code === 'SECURITY_CHECK' ? 2 : 1;
  } finally {
    for (const record of records) summary[record.status] = (summary[record.status] || 0) + 1;
    try {
      await mkdir(dirname(RESULTS_PATH), { recursive: true });
      await writeFile(RESULTS_PATH, `${JSON.stringify({ at: new Date().toISOString(), dry: options.dry, summary, fatal, results: records }, null, 2)}\n`, 'utf8');
      log(`状态统计：${JSON.stringify(summary)}`);
      log(`结果已写入：${RESULTS_PATH}`);
    } catch (error) {
      console.error(`写入结果文件失败：${error.message}`);
      process.exitCode = 1;
    }
    await close();
  }
}

main().catch((error) => {
  console.error(`运行失败：${error.message}`);
  process.exitCode = 1;
});
