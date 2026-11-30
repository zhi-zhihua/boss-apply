#!/usr/bin/env node
/**
 * BOSS 直聘批量打招呼 + 按 JD 发送自我介绍。
 * 仅通过 cdp.mjs 操作浏览器，不自行实现 CDP，也不使用第三方依赖。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync, appendFileSync, mkdirSync } from 'node:fs';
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
import { ensureEdge } from './session.mjs';
import {
  openDb,
  recordApplication,
  exportJson,
  closeDb,
  DATA_DIR,
} from './db.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
// 个人画像优先读数据目录（用户可改），不存在再回退代码目录模板。
const PROFILE_PATH = existsSync(join(DATA_DIR, 'profile.json'))
  ? join(DATA_DIR, 'profile.json')
  : resolve(SCRIPT_DIR, '../assets/profile.json');
const PENDING_PATH = join(DATA_DIR, 'out', 'pending-ledger.jsonl');
const RESULTS_PATH = join(DATA_DIR, 'out', 'apply-results.json');
const CHAT_URL = 'https://www.zhipin.com/web/geek/chat';

/** 中文日志，便于逐岗追踪。 */
const log = (message) => console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${message}`);

/** 解析命令行；--start 是从 0 开始的数组下标，--limit 限制本次读取的岗位数。 */
function parseArgs(argv) {
  const options = { input: '', limit: Infinity, start: 0, dry: false, ledgerCheck: false, retryUncertain: false, allowContacted: false, port: 9222 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--ledger-check') { options.ledgerCheck = true; continue; }
    if (arg === '--retry-uncertain') { options.retryUncertain = true; continue; }
    // 允许对「详情页显示继续沟通」的岗位补发定制文案（用于当天失败需补发的场景）。
    if (arg === '--allow-contacted') { options.allowContacted = true; continue; }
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

/** DB 是权威；独立待核实日志仅用于阻止已发送写库失败后的自动重发。 */
function loadEvidence() {
  const appliedByJob = exportJson().applied;
  if (existsSync(PENDING_PATH)) {
    const lines = readFileSync(PENDING_PATH, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      const record = JSON.parse(line); // 损坏证据不能静默忽略，必须在浏览器启动前报错。
      if (!record.jobId || !record.stage) throw new Error('待核实台账日志结构无效');
      appliedByJob[record.jobId] = { ...appliedByJob[record.jobId], ...record.job, stage: record.stage, pending: true };
    }
  }
  const appliedCompanies = new Map();
  for (const [jobId, application] of Object.entries(appliedByJob)) {
    const company = String(application.company || '').trim();
    if (company && !appliedCompanies.has(company)) appliedCompanies.set(company, { jobId, ...application });
  }
  return { appliedByJob, appliedCompanies };
}

/** 离线检查与实际投递必须共用同一去重判定。 */
function dedupeDecision(job, profile, appliedByJob, appliedCompanies) {
  const jobId = String(job.jobId || '').trim();
  if (!jobId) return { status: 'invalid-job', note: '' };
  const previous = appliedByJob[jobId];
  const retrying = previous?.stage === 'uncertain' && !previous.pending && profile.retryUncertain === true;
  if (previous && !retrying) {
    return { status: previous.pending ? 'skipped-pending' : previous.stage === 'uncertain' ? 'skipped-uncertain' : 'skipped-ledger', note: previous.pending ? '发送证据待人工核实，禁止自动重发' : '' };
  }
  const companyApplication = appliedCompanies.get(String(job.company || '').trim());
  if (profile.dedupeByCompany !== false && companyApplication && !retrying) {
    return { status: 'skipped-company', note: `该公司已投过 ${companyApplication.jobName || '未知岗位'} 岗` };
  }
  return { status: 'eligible', note: '' };
}

function appendPending(jobId, job, status, stage, note, error) {
  mkdirSync(dirname(PENDING_PATH), { recursive: true });
  appendFileSync(PENDING_PATH, `${JSON.stringify({ at: new Date().toISOString(), source: 'apply.mjs', jobId, job, status, stage, note, error: error.message, action: 'manual-review-no-auto-resend' })}\n`, 'utf8');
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

// 新版弹窗：点「立即沟通」后弹出「已向BOSS发送消息」，必须点「继续沟通」才进入聊天页。
const FIND_SENT_DIALOG = `(() => {
  const body = document.body ? document.body.innerText : '';
  if (!body.includes('已向BOSS发送消息') && !body.includes('已向 BOSS 发送消息')) return null;
  for (const el of document.querySelectorAll('a,button,div,span')) {
    if ((el.textContent || '').trim() !== '继续沟通') continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 20 || r.height <= 10 || r.top <= 0 || r.top >= window.innerHeight) continue;
    return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), via: 'sent-dialog' };
  }
  return { found: false };
})()`;

// BOSS 2026-11 改版：点「立即沟通」后直接在弹窗里聊天（textarea.input-area + .send-message）。
const HAS_POPUP_CHAT = `!!document.querySelector('textarea.input-area')`;
// 轮询等待弹窗聊天出现（点击后渲染有延迟）；最多等 maxMs 毫秒。
async function waitForPopupChat(send, maxMs = 6000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (await evaluate(send, HAS_POPUP_CHAT)) return true;
    await sleep(400);
  }
  return false;
}

/**
 * 等待聊天就绪（BOSS 2026-11 实际行为）：
 *  - JS 点击 <a redirect-url> 后约 1s 直接跳到聊天页并打开会话，输入框即出现；
 *  - 若此前已沟通过，会弹「已向BOSS发送消息」确认框，需点其中「继续沟通」后自动跳转。
 * 返回 { type: 'chat' | 'popup' | 'none', dialogClicked }。
 */
async function waitForChatReady(send, maxMs = 15000) {
  const deadline = Date.now() + maxMs;
  let dialogClicked = 0;
  // 导航期（JS 点击后跳 /web/geek/chat）Runtime.evaluate 可能抛 “Execution context was destroyed”，
  // 这属于正常跳转中间态，必须当作“还在加载”继续轮询，否则会把成功跳转误记成 error。
  const isNavigationError = (error) => /context|destroyed|Cannot find context|navigation|Target closed/i.test(String(error && error.message || ''));
  while (Date.now() < deadline) {
    let st;
    try {
      st = await evaluate(send, `(() => {
        const ta = !!document.querySelector('textarea.input-area');
        const ci = (() => {
          const e = document.querySelector('.chat-input[contenteditable="true"], .chat-input[contenteditable]');
          if (!e) return false;
          const r = e.getBoundingClientRect();
          return r.width > 4 && r.height > 0;
        })();
        // 只在弹窗容器（fixed 定位）内找「继续沟通」，避免点到背景页面同名按钮。
        let dlgBtn = null;
        const body = document.body ? document.body.innerText : '';
        if (body.includes('已向BOSS发送消息') || body.includes('已向 BOSS 发送消息')) {
          for (const el of document.querySelectorAll('a,button,div,span')) {
            if ((el.textContent || '').replace(/\\s+/g, '') !== '继续沟通') continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 20 || r.height <= 10) continue;
            let p = el, inFixed = false;
            while (p && p !== document.body) {
              if (getComputedStyle(p).position === 'fixed') { inFixed = true; break; }
              p = p.parentElement;
            }
            if (inFixed) { dlgBtn = { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) }; break; }
          }
        }
        return { ta, ci, dlgBtn };
      })()`);
    } catch (error) {
      if (isNavigationError(error)) { await sleep(400); continue; }
      throw error;
    }
    if (st.ci) return { type: 'chat', dialogClicked };
    if (st.ta) return { type: 'popup', dialogClicked };
    if (st.dlgBtn) {
      log('  检测到“已向BOSS发送消息”确认框，点击“继续沟通”');
      // BOSS 2026-11 起该按钮（.btn.btn-sure）坐标点击无效，必须 JS click——与新版发送按钮同类。
      // 实测：坐标点击后弹窗不消失、反复重试最终超时；JS click 后约 3s 进入聊天页且 .chat-input 就绪。
      // 注意：不能用 querySelector 取全局第一个 .btn-sure（可能是背景页控件），
      // 必须遍历候选并按「文本=继续沟通 + 可见 + 在弹窗容器内」三重筛选。
      let jsDialogClicked = false;
      try {
        jsDialogClicked = await evaluate(send, `(() => {
          const inDialog = (el) => {
            let p = el;
            while (p && p !== document.body) {
              const cls = String(p.className || '');
              if (/dialog-wrap|greet-pop|greet-boss-pop|dialog-container|zp-dialog/.test(cls)) return true;
              if (getComputedStyle(p).position === 'fixed') return true;
              p = p.parentElement;
            }
            return false;
          };
          const candidates = [...document.querySelectorAll('.btn.btn-sure, .btn-sure, a, button')];
          const b = candidates.find((el) => {
            const r = el.getBoundingClientRect();
            if (r.width <= 20 || r.height <= 10) return false;
            if ((el.textContent || '').replace(/\\s+/g, '') !== '继续沟通') return false;
            return inDialog(el);
          });
          if (!b) return false;
          b.click();
          return true;
        })()`);
      } catch (error) {
        if (!isNavigationError(error)) throw error;
        // 点击后已在跳转，按成功处理，交给下一轮轮询确认聊天页。
        jsDialogClicked = true;
      }
      if (!jsDialogClicked) {
        log('  JS 点击弹窗按钮失败，回退坐标点击');
        await clickAt(send, st.dlgBtn.x, st.dlgBtn.y);
      }
      dialogClicked += 1;
      await sleep(rand(1200, 2000));
      continue;
    }
    await sleep(400);
  }
  return { type: 'none', dialogClicked };
}
// 用原生 setter 写入 textarea 并派发 input 事件（普通 Input.insertText 对该弹窗无效）。
function setPopupText(send, text) {
  return evaluate(send, `(() => {
    const ta = document.querySelector('textarea.input-area');
    if (!ta) return -1;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${JSON.stringify(text)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new Event('change', { bubbles: true }));
    return ta.value.length;
  })()`);
}
// JS click 发送按钮（坐标点击对该按钮无效）；返回是否成功。
function clickPopupSend(send) {
  return evaluate(send, `(() => {
    const sb = document.querySelector('.send-message');
    if (!sb || /disable/.test(String(sb.className))) return false;
    sb.click();
    return true;
  })()`);
}
// 弹窗内验证：文案是否出现在弹窗文本里。
function popupHasSent(send, text) {
  return evaluate(send, `(() => {
    const dlg = [...document.querySelectorAll('div')].find(e => {
      const r = e.getBoundingClientRect();
      return r.width > 250 && getComputedStyle(e).position === 'fixed' && (e.innerText||'').includes('订阅回复消息');
    });
    if (!dlg) return false;
    const needle = ${JSON.stringify(String(text).slice(0, 20))};
    return (dlg.innerText || '').includes(needle);
  })()`);
}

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
  // 只在聊天页用输入框查找；职位页上的 contenteditable/chat-input 类名可能是误匹配。
  const onChatPage = await evaluate(send, `/\\/web\\/geek\\/chat/.test(location.href)`);
  let input = onChatPage ? (await evaluate(send, FIND_INPUT) || await evaluate(send, FIND_INPUT_LOOSE)) : null;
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
      return r && r.width >= 40 && r.left <= 320;
    });
    let target = null, via = '';
    // 1) 名称匹配
    for (const el of valid) {
      const t = (el.innerText || el.textContent || '');
      if ((company && t.includes(company)) || (jobName && t.includes(jobName))) { target = el; via = 'name'; break; }
    }
    // 2) 时间等于当前分钟的最新会话（刚建立的沟通）
    if (!target) for (const el of valid) {
      const t = (el.innerText || '');
      if (t.slice(0,5).includes(hhmm)) { target = el; via = 'fresh'; break; }
    }
    if (!target) return null;
    // 关键：先滚动到视口内再取坐标，否则点在视口外无效。
    target.scrollIntoView({ block: 'center' });
    const r = target.getBoundingClientRect();
    return { x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2), via };
  })()`);
  if (!conversation) throw new Error('消息页找不到匹配该公司/岗位或刚建立的会话，为避免发错对象已跳过');
  log(`  定位会话 via=${conversation.via}`);
  await clickAt(send, conversation.x, conversation.y);
  // 等待聊天区真正渲染（chat-no-data 消失、出现输入框）
  for (let w = 0; w < 8; w++) {
    await sleep(500);
    input = await evaluate(send, FIND_INPUT) || await evaluate(send, FIND_INPUT_LOOSE);
    if (input) break;
  }
  if (!input) throw new Error('打开目标会话后仍未找到聊天输入框');
  return input;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  // 保护/迁移旧台账及读取发送证据必须早于任何 Edge/CDP 操作；失败则不发消息。
  openDb();
  try {
  const { appliedByJob, appliedCompanies } = loadEvidence();
  if (options.ledgerCheck) {
    const source = await readJson(resolve(options.input), '输入岗位 JSON');
    if (!Array.isArray(source)) throw new Error('输入 JSON 必须是岗位数组');
    const profile = existsSync(join(DATA_DIR, 'profile.json')) ? await readJson(join(DATA_DIR, 'profile.json'), '候选人画像') : {};
    if (options.retryUncertain) profile.retryUncertain = true;
    const jobs = source.slice(options.start, options.limit === Infinity ? undefined : options.start + options.limit);
    const results = jobs.map((job) => ({ jobId: String(job?.jobId || ''), ...dedupeDecision(job || {}, profile, appliedByJob, appliedCompanies) }));
    const summary = {};
    for (const result of results) summary[result.status] = (summary[result.status] || 0) + 1;
    console.log(JSON.stringify({ ledgerCheck: true, summary, results }, null, 2));
    return; // 不启动浏览器、不写业务台账/快照/结果文件（首次初始化迁移除外）。
  }
  // 自动拉起专用 Edge，并靠 cookie 备份恢复登录态。
  await ensureEdge({ port: options.port });
  const { send, close } = await connectCDP(options.port);
  const summary = {};
  const records = [];
  let fatal = null;
  let scanned = 0;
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

    const [profile, source] = await Promise.all([
      readJson(PROFILE_PATH, '候选人画像'),
      readJson(resolve(options.input), '输入岗位 JSON'),
    ]);
    if (!Array.isArray(source)) throw new Error('输入 JSON 必须是 search.mjs 产出的岗位数组');
    if (options.retryUncertain) profile.retryUncertain = true;
    const jobs = source.slice(options.start, options.limit === Infinity ? undefined : options.start + options.limit);
    const rawMaxPerRun = Number(profile.pacing?.maxPerRun);
    const maxPerRun = Number.isFinite(rawMaxPerRun) && rawMaxPerRun > 0 ? Math.floor(rawMaxPerRun) : 20;
    // 扫描上限只约束"真实打开过详情页"的岗位；纯离线跳过不碰浏览器，不计入且无需间隔。
    // 必须有限且不小于发送上限，否则可能出现"永远投不满"或退化成无界扫描。
    const configuredScan = Number(profile.pacing?.maxScanPerRun);
    const maxScanPerRun = Number.isFinite(configuredScan) && configuredScan >= maxPerRun
      ? Math.floor(configuredScan)
      : maxPerRun * 3;
    const gapMs = Array.isArray(profile.pacing?.gapMs) ? profile.pacing.gapMs : [8000, 14000];
    log(`本次读取 ${jobs.length} 个岗位；单轮最多发送 ${maxPerRun} 个、最多访问详情页 ${maxScanPerRun} 个${options.dry ? '（演练模式）' : ''}`);

    for (let index = 0; index < jobs.length; index += 1) {
      if (scanned >= maxScanPerRun || sentCount >= maxPerRun) {
        log(`已达到上限（扫描 ${scanned}/${maxScanPerRun}，发送 ${sentCount}/${maxPerRun}），停止处理后续岗位`);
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
        const decision = dedupeDecision(job, profile, appliedByJob, appliedCompanies);
        if (decision.status !== 'eligible') {
          status = decision.status;
          note = decision.note;
          log(status === 'skipped-uncertain' ? '  上次发送结果不确定，默认跳过（可设 retryUncertain=true 重试）' : note ? `  ${note}，跳过` : '  已在投递台账，跳过');
        } else {
          await gotoPage(send, `https://www.zhipin.com/job_detail/${encodeURIComponent(jobId)}.html`);
          await sleep(rand(900, 1500));
          await assertNoSecurityCheck(send);
          const button = await evaluate(send, FIND_GREET_BUTTON);
          if (!button) {
            status = 'no-button';
            note = '未找到“立即沟通”或“继续沟通”按钮';
          } else if (button.text === '继续沟通' && !options.allowContacted) {
            // 「继续沟通」= 该岗位此前已发起过沟通；台账里没有记录说明台账缺失（历史数据丢失），
            // 此时再发一次定制文案会给同一 HR 重复打招呼。默认跳过，只统计不打扰。
            // 若确知只是当天默认招呼已发、定制文案未发出，可加 --allow-contacted 补发。
            status = 'skipped-contacted';
            note = '详情页显示「继续沟通」（此前已联系过，台账缺记录），为避免重复打招呼跳过';
            log(`  ${note}`);
          } else {
            if (button.text === '继续沟通') log('  详情页显示「继续沟通」；--allow-contacted 已开启，补发定制文案');
            copy = buildMessage(job, profile);
            log(`  将点击“${button.text}” (${Math.round(button.x)}, ${Math.round(button.y)})；招呼 ${Array.from(copy.greeting).length} 字，自我介绍 ${Array.from(copy.introduction).length} 字，匹配经历 ${copy.matchedCount} 条`);
            if (options.dry) {
              status = 'dry';
              log(`  [演练] 不点击、不输入、不发送；完整文案共 ${Array.from(copy.message).length} 字`);
            } else {
              // BOSS 用 <a redirect-url> 实现沟通，JS 点击比坐标点击更可靠（坐标常点偏导致无反应）。
              // 「继续沟通」按钮没有 redirect-url，JS click 失败时回退到坐标点击。
              const jsClicked = await evaluate(send, `(() => {
                const el = [...document.querySelectorAll('a[redirect-url]')].find(e => /\\/web\\/geek\\/chat/.test(e.getAttribute('redirect-url')||'') && e.getBoundingClientRect().width > 4);
                if (el) { el.click(); return true; }
                return false;
              })()`);
              if (!jsClicked) {
                log('  未找到 redirect-url 链接，坐标点击沟通按钮');
                await clickAt(send, button.x, button.y);
              }
              // 统一等待聊天就绪：约1s直接进聊天页；若弹确认框则点「继续沟通」后自动跳转。
              const ready = await waitForChatReady(send, 15000);
              log(`  聊天就绪：${ready.type}${ready.dialogClicked ? `（处理确认框 ${ready.dialogClicked} 次）` : ''}`);
              let sentOk = false;
              if (ready.type === 'popup') {
                // 弹窗聊天：textarea.input-area + .send-message
                const written = await setPopupText(send, copy.message);
                await sleep(rand(300, 600));
                if (written >= 20) {
                  const clicked = await clickPopupSend(send);
                  await sleep(rand(1500, 2500));
                  sentOk = clicked && await popupHasSent(send, copy.message);
                }
                status = sentOk ? 'sent' : 'uncertain';
                note = `弹窗发送 written=${written} verified=${sentOk}`;
              } else if (ready.type === 'chat') {
                // 聊天页 contenteditable：insertText → dispatch input 激活按钮 → 点「发送」
                await evaluate(send, `(() => {
                  const el = document.querySelector('.chat-input[contenteditable="true"], .chat-input[contenteditable]');
                  if (el) el.focus();
                })()`);
                await sleep(rand(300, 600));
                await insertText(send, copy.message);
                await sleep(rand(300, 600));
                const inputLength = await evaluate(send, INPUT_LENGTH);
                if (inputLength < 20) {
                  status = 'input-failed';
                  note = `输入后输入框长度仅 ${inputLength}`;
                } else {
                  await evaluate(send, `(() => {
                    const el = document.querySelector('.chat-input[contenteditable="true"], .chat-input[contenteditable]');
                    if (el) {
                      el.dispatchEvent(new Event('input', { bubbles: true }));
                      el.dispatchEvent(new Event('change', { bubbles: true }));
                    }
                  })()`);
                  await sleep(400);
                  // BOSS 改版后 Enter 不发送；发送按钮用 JS click（实测坐标点击无效，JS click 有效）。
                  // 按钮可能延迟启用，最多重试 ~3s。
                  let sendRes = 'no-btn';
                  for (let t = 0; t < 10; t += 1) {
                    sendRes = await evaluate(send, `(() => {
                      const b = [...document.querySelectorAll('a,button,div')].find(e =>
                        (e.textContent||'').trim()==='发送' && /btn-send/.test(String(e.className)) && e.getBoundingClientRect().width>10);
                      if (!b) return 'no-btn';
                      if (/disabled/.test(String(b.className))) return 'disabled';
                      b.click();
                      return 'clicked';
                    })()`);
                    if (sendRes === 'clicked') break;
                    await sleep(300);
                  }
                  if (sendRes !== 'clicked') {
                    // 兜底：按钮仍禁用/未找到时，用坐标点击 + Enter 各试一次。
                    const sb = await evaluate(send, `(() => {
                      const b = [...document.querySelectorAll('a,button,div')].find(e =>
                        (e.textContent||'').trim()==='发送' && /btn-send/.test(String(e.className)) && e.getBoundingClientRect().width>10);
                      if (!b) return null;
                      const r = b.getBoundingClientRect();
                      return { x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2) };
                    })()`);
                    if (sb) await clickAt(send, sb.x, sb.y);
                    await pressEnter(send);
                  }
                  await sleep(rand(1800, 2800));
                  const remainingLength = await evaluate(send, INPUT_LENGTH);
                  status = remainingLength >= 0 && remainingLength < 10 ? 'sent' : 'uncertain';
                  note = `发送后输入框长度=${remainingLength}`;
                  sentOk = status === 'sent';
                }
              } else {
                // 15s 内始终没有输入框：不重载页面（会冲掉已打开的会话），直接判失败跳过下一家。
                status = 'error';
                note = '等待 15s 未出现聊天输入框（定制文案未发送）';
              }
              // sent 和 uncertain 都写台账，stage 区分；默认连 uncertain 也跳过，避免重复发送。
              if (status === 'sent' || status === 'uncertain') {
                const stage = status === 'sent' ? 'greeted' : 'uncertain';
                // 先保存本批发送证据，再尝试原子写岗位+应用+事件；写库错误绝不把已发当未发。
                appliedByJob[jobId] = {
                  jobName,
                  company: job.company || '',
                  city: job.city || '',
                  stage,
                  at: new Date().toISOString(),
                };
                const appliedCompany = String(job.company || '').trim();
                if (appliedCompany && !appliedCompanies.has(appliedCompany)) {
                  appliedCompanies.set(appliedCompany, { jobId, ...appliedByJob[jobId] });
                }
                try {
                  recordApplication(jobId, stage, note, { job });
                  log('  台账已更新：SQLite');
                } catch (error) {
                  appliedByJob[jobId].pending = true;
                  const originalNote = note;
                  note = `${originalNote}；写库失败，待人工核实：${error.message}`;
                  process.exitCode = 1;
                  fatal = { code: 'LEDGER_WRITE_FAILED', message: error.message };
                  try {
                    appendPending(jobId, job, status, stage, originalNote, error);
                  } catch (journalError) {
                    // 证据无法持久化时立即中止，当前发送状态仍保留在结果中。
                    fatal = { code: 'PENDING_LEDGER_FAILED', message: journalError.message };
                  }
                  console.error(`  ${note}（不会自动重发）`);
                }
              } else {
                log('  ⚠️ 发送结果不确定，未写入台账（可人工核实后重跑该岗）');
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
      // 纯离线跳过（不碰浏览器）不计入访问上限；其余状态都真实打开过详情页，必须计入并保持拟人间隔。
      const offlineSkip = status === 'skipped-ledger' || status === 'skipped-company'
        || status === 'skipped-uncertain' || status === 'skipped-pending';
      if (!offlineSkip) scanned += 1;
      if (status === 'sent' || status === 'uncertain') sentCount += 1;
      records.push({ jobId, jobName, company: job.company || '', status, note });
      log(`  状态：${status}${note ? `（${note}）` : ''}`);
      if (fatal) break; // 已发送但写库/留证失败，停止后续发送，保留原 status。

      if (scanned < maxScanPerRun && sentCount < maxPerRun && index < jobs.length - 1) {
        if (offlineSkip) {
          // 未访问页面，无需拟人间隔，仅极小停顿避免日志刷屏。
          await sleep(rand(150, 400));
        } else {
          // 只要打开过详情页（含 skipped-contacted / no-button / error），一律维持 8-14s 拟人节奏。
          const gap = rand(Number(gapMs[0]) || 8000, Number(gapMs[1]) || 14000);
          log(`  间隔 ${Math.round(gap / 100) / 10} 秒后继续`);
          await sleep(gap);
        }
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
  } finally {
    closeDb(); // 含 Edge/CDP 连接失败与离线检查的所有退出路径。
  }
}

main().catch((error) => {
  console.error(`运行失败：${error.message}`);
  process.exitCode = 1;
});
