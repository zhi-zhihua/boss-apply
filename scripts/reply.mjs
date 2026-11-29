#!/usr/bin/env node
// reply.mjs —— BOSS直聘 回复监测 + 对方回复后自动发附件简历
//
// 用法：
//   node reply.mjs [--once] [--interval 60] [--port 9222]
//
// 流程：
//   1) checkLogin 预检；未登录退出码 1
//   2) gotoPage 到消息页 https://www.zhipin.com/web/geek/chat
//   3) evaluate 扫左侧会话列表，找出"有新回复/未读"的会话
//   4) 逐个会话：点开 → 读右侧最新一条 → 判断是否 HR 所发 → 查台账去重
//      → uploadFiles 发附件简历 → 处理"发送"确认 → 可选补一句话 → 台账落盘
//   5) 每轮结束打印处理数量；非 --once 时 sleep interval 秒后重复
//
// 安全校验（命中即停止，绝不在异常页面继续操作）：
//   - 页面 URL 含 login / verify / captcha / safe / risk 等关键词
//   - body.innerText 出现 "安全验证" / "滑块" / "拖动" / "风险" 等
//
// 严格只 import 契约里 ./cdp.mjs 的导出，不自己实现 CDP。
// 只用 Page/Runtime/Input/DOM/Network 域，禁 Debugger / isolated worlds。

import fs from 'node:fs';
import path from 'node:path';
import { openDb, closeDb, exportJson, recordApplication, hasResumeSent, DATA_DIR } from './db.mjs';
import { fileURLToPath } from 'node:url';
import {
  connectCDP,
  evaluate,
  gotoPage,
  clickAt,
  insertText,
  pressEnter,
  uploadFiles,
  checkLogin,
  sleep,
  rand,
} from './cdp.mjs';
import { ensureEdge } from './session.mjs';

// ─────────────────────────────────────────────────────────────
// 路径与配置
// ─────────────────────────────────────────────────────────────
const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const SKILL_DIR  = path.resolve(__dirname, '..');
const PENDING_PATH = path.join(DATA_DIR, 'out', 'pending-ledger.jsonl');
// 个人画像优先读数据目录（用户可改），不存在再回退代码目录模板。
const PROFILE    = fs.existsSync(path.join(DATA_DIR, 'profile.json'))
  ? path.join(DATA_DIR, 'profile.json')
  : path.join(SKILL_DIR, 'assets', 'profile.json');

const CHAT_URL = 'https://www.zhipin.com/web/geek/chat';

// 安全校验关键词（URL 与正文各一组）
const SAFE_URL_KEYS  = ['login', 'verify', 'captcha', '/safe', 'risk', 'wapi/zpAntispam'];
const SAFE_TEXT_KEYS = ['安全验证', '滑块', '拖动滑块', '账号异常', '风险', '请完成验证'];

// ─────────────────────────────────────────────────────────────
// 小工具
// ─────────────────────────────────────────────────────────────
function log(...a)  { console.log('[reply]', ...a); }
function warn(...a) { console.warn('[reply][警告]', ...a); }

function readJson(p, fallback) {
  try {
    if (!fs.existsSync(p)) return fallback;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    warn(`读取 JSON 失败 ${p}: ${e.message}`);
    return fallback;
  }
}

function parseArgs(argv) {
  const args = { once: false, interval: 60, port: 9222 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--once') args.once = true;
    else if (a === '--interval') args.interval = Math.max(5, Number(argv[++i]) || 60);
    else if (a === '--port')     args.port     = Number(argv[++i]) || 9222;
    else if (a.startsWith('--interval=')) args.interval = Math.max(5, Number(a.slice(11)) || 60);
    else if (a.startsWith('--port='))     args.port     = Number(a.slice(7)) || 9222;
  }
  return args;
}

// 安全校验：命中返回字符串原因，未命中返回 null
async function hitSafety(send) {
  try {
    const url = await evaluate(send, 'location.href');
    if (typeof url === 'string') {
      const low = url.toLowerCase();
      for (const k of SAFE_URL_KEYS) {
        if (low.includes(k.toLowerCase())) return `URL 命中安全校验关键词 "${k}" → ${url}`;
      }
    }
    // 注意：这里不查 innerText 做"发送验证"，仅做"安全校验"用
    const text = await evaluate(
      send,
      '(document.body && document.body.innerText || "").slice(0, 4000)'
    );
    if (typeof text === 'string') {
      for (const k of SAFE_TEXT_KEYS) {
        if (text.includes(k)) return `正文命中安全校验关键词 "${k}"`;
      }
    }
  } catch (e) {
    // 读取失败也按安全处理，宁可停止
    return `安全校验读取异常：${e.message}`;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// 台账：以 (公司+岗位/HR名) 作为 key，粗粒度匹配；简历去重
// ─────────────────────────────────────────────────────────────
export function loadLedger() {
  const ledger = exportJson(); // 无参只返回DB结构（含累计resumeAt），绝不读写JSON快照。
  if (fs.existsSync(PENDING_PATH)) {
    for (const line of fs.readFileSync(PENDING_PATH, 'utf8').split(/\r?\n/).filter(Boolean)) {
      const record = JSON.parse(line);
      if (!record.jobId || !record.stage) throw new Error('待核实台账日志结构无效');
      const previous = ledger.applied[record.jobId] || {};
      ledger.applied[record.jobId] = { ...previous, ...record.job, stage: record.stage, resumeAt: record.stage === 'resume_sent' ? record.at : previous.resumeAt, pending: true };
    }
  }
  return ledger;
}

export function resumeWasSent(jobId, rec) {
  return Boolean(rec?.resumeAt || rec?.pending || hasResumeSent(jobId));
}

function saveLedger(jobId, job, note) {
  recordApplication(jobId, 'resume_sent', note, { job });
}

function appendPending(jobId, job, note, error) {
  fs.mkdirSync(path.dirname(PENDING_PATH), { recursive: true });
  fs.appendFileSync(PENDING_PATH, `${JSON.stringify({ at: new Date().toISOString(), source: 'reply.mjs', jobId, job, status: 'sent', stage: 'resume_sent', note, error: error.message, action: 'manual-review-no-auto-resend' })}\n`, 'utf8');
}

// 在台账里找"该会话对应岗位"的条目
// 优先用会话里抽到的岗位名匹配 jobName；退化用公司名包含匹配
function findLedgerEntry(ledger, convo) {
  const { name, jobTitle } = convo;
  const entries = Object.entries(ledger.applied);
  // 1) 精确：jobName 命中
  if (jobTitle) {
    for (const [jobId, rec] of entries) {
      if (rec.jobName && jobTitle.includes(rec.jobName)) return { jobId, rec };
      if (rec.jobName && rec.jobName.includes(jobTitle)) return { jobId, rec };
    }
  }
  // 2) 公司名互相包含
  if (name) {
    for (const [jobId, rec] of entries) {
      if (rec.company && (name.includes(rec.company) || rec.company.includes(name))) {
        return { jobId, rec };
      }
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// 步骤 3：扫描会话列表，找出"有新回复/未读"的会话
// ─────────────────────────────────────────────────────────────
const JS_SCAN_CONVERSATIONS = `(() => {
  // 兼容几种 BOSS 聊天列表 DOM：优先 .friend-content，再兜底
  const sels = ['.friend-content', '[class*="friend-item"]', '[class*="chat-item"]', '[class*="friend"]'];
  let items = [];
  for (const s of sels) {
    const list = Array.from(document.querySelectorAll(s));
    if (list.length) { items = list; break; }
  }
  // 去重（同一个元素可能被多个 selector 命中）
  items = Array.from(new Set(items));

  const out = [];
  const vw = window.innerWidth;

  items.forEach((el, idx) => {
    // 必须落在左侧会话列（避免命中右侧聊天内容里的同名 class）
    const r = el.getBoundingClientRect();
    if (!r || r.width < 40 || r.height < 20) return;
    if (r.left > 320) return;            // 左侧栏
    if (r.bottom < 0 || r.top > window.innerHeight) return;

    // 名字：优先 .name / .friend-name / [class*="name"]，兜底取首行
    let name = '';
    const nameEl = el.querySelector('.name, .friend-name, [class*="name"], [class*="title"]');
    if (nameEl) name = (nameEl.innerText || nameEl.textContent || '').trim();
    if (!name) {
      const t = (el.innerText || '').trim().split('\\n')[0] || '';
      name = t.trim();
    }

    // 岗位名（若能拿到）：常见 .job-title / [class*="job"]
    let jobTitle = '';
    const jobEl = el.querySelector('[class*="job"], [class*="position"]');
    if (jobEl) jobTitle = (jobEl.innerText || jobEl.textContent || '').trim();

    // 未读徽标：数字 > 0
    let unread = 0;
    const badges = el.querySelectorAll('.unread, [class*="badge"], [class*="unread"]');
    badges.forEach(b => {
      const t = (b.innerText || b.textContent || '').trim();
      const n = parseInt(t, 10);
      if (!isNaN(n) && n > unread) unread = n;
    });

    // 最后一条消息是不是我方发的（在列表里能看到的摘要）
    let lastFromSelf = null; // 未知
    // 常见约定：以 "[我]" / "我：" 开头，或带 self/mine class
    const lastEl = el.querySelector('[class*="last"], [class*="msg"], [class*="digest"], [class*="desc"]');
    const lastText = (lastEl ? (lastEl.innerText || lastEl.textContent) : '').trim();
    if (lastText) {
      if (/^(我|\\[我\\])[:：]/.test(lastText)) lastFromSelf = true;
      else if (lastFromSelf === null) lastFromSelf = false;
    }
    const selfNode = el.querySelector('[class*="self"], [class*="mine"], .item-self');
    if (selfNode) lastFromSelf = true;

    const hasReply = (unread > 0) || (lastFromSelf === false);
    if (!hasReply) return;

    const cx = Math.round(r.left + r.width / 2);
    const cy = Math.round(r.top + r.height / 2);
    out.push({ name, jobTitle, index: idx, x: cx, y: cy, unread, lastFromSelf });
  });

  return out;
})()`;

// ─────────────────────────────────────────────────────────────
// 步骤 4b：读右侧消息面板，判断最新一条是不是 HR 所发
// ─────────────────────────────────────────────────────────────
const JS_READ_LAST_MESSAGES = `(() => {
  const vw = window.innerWidth;
  // 右侧面板：x > 320，避开左侧会话列表污染
  // 常见消息气泡：.item-self / .item-friend / [class*="msg"] / [class*="bubble"]
  const all = Array.from(document.querySelectorAll(
    '.message-item, .msg-item, [class*="message"], [class*="bubble"], [class*="item-self"], [class*="item-friend"]'
  ));
  const right = all.filter(el => {
    const r = el.getBoundingClientRect();
    return r && r.width > 0 && r.left > 320 && r.right <= vw + 2;
  });
  // 取最后 6 条
  const tail = right.slice(-6).map(el => {
    const cls = el.className || '';
    const r = el.getBoundingClientRect();
    const isSelfByClass = /item-self|\\bself\\b|mine/i.test(cls);
    const isSelfByPos   = (r.left + r.width / 2) > (vw * 0.62); // 气泡偏右
    const text = (el.innerText || el.textContent || '').trim().slice(0, 200);
    return { cls: String(cls).slice(0, 80), text, isSelfByClass, isSelfByPos,
             cx: Math.round(r.left + r.width/2), cy: Math.round(r.top + r.height/2) };
  });
  // 最新一条 = 最后一个
  const last = tail[tail.length - 1] || null;
  let lastFromHR = null; // 未知
  if (last) {
    if (last.isSelfByClass) lastFromHR = false;
    else if (last.isSelfByPos) lastFromHR = false;
    else lastFromHR = true;
  }
  return { count: right.length, tail, lastFromHR };
})()`;

// ─────────────────────────────────────────────────────────────
// 步骤 4e：上传后可能的"发送/确认"按钮
// ─────────────────────────────────────────────────────────────
const JS_FIND_SEND_BTN = `(() => {
  const vw = window.innerWidth;
  const cands = Array.from(document.querySelectorAll('button, [role="button"], .btn, [class*="send"], [class*="confirm"]'));
  const right = cands.filter(el => {
    const r = el.getBoundingClientRect();
    if (!r || r.width < 20 || r.height < 16) return false;
    if (r.left <= 320) return false;
    const t = (el.innerText || el.textContent || '').trim();
    return /^(发送|确认|确定|Send)$/i.test(t) || /btn-send|btn-confirm/.test(el.className||'');
  });
  if (!right.length) return null;
  // 取视口内最靠下的一个（一般在输入框右下）
  right.sort((a,b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
  const el = right[0];
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2),
           text: (el.innerText||el.textContent||'').trim() };
})()`;

// 找"发文件/附件"图标（一般是个回形针📎 或 "文件" 字样）
const JS_FIND_ATTACH_ICON = `(() => {
  const vw = window.innerWidth;
  const cands = Array.from(document.querySelectorAll('[class*="attach"], [class*="file"], [class*="clip"], [title*="文件"], [title*="附件"], [aria-label*="文件"]'));
  const right = cands.filter(el => {
    const r = el.getBoundingClientRect();
    return r && r.width >= 12 && r.height >= 12 && r.left > 320 && r.top > 100 && r.bottom < vw + 2000;
  });
  if (!right.length) return null;
  const el = right[0];
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
})()`;

// 是否已存在 file input
const JS_HAS_FILE_INPUT = `(() => {
  const i = document.querySelector("input[type='file'][accept*='pdf'], input[type='file']");
  return !!i;
})()`;

// ─────────────────────────────────────────────────────────────
// 处理单个会话
// ─────────────────────────────────────────────────────────────
async function handleConversation(send, convo, ledger, profile, dryRun) {
  const tag = `「${convo.name || '?'}${convo.jobTitle ? '/' + convo.jobTitle : ''}」`;
  log(`处理会话 ${tag}，未读=${convo.unread}，列表判定 lastFromSelf=${convo.lastFromSelf}`);

  // a. 点开
  await clickAt(send, convo.x, convo.y);
  await sleep(rand(800, 1500));

  // b. 读右侧消息
  const panel = await evaluate(send, JS_READ_LAST_MESSAGES);
  log(`  右侧消息条数=${panel?.count ?? 0}，最新一条判定 lastFromHR=${panel?.lastFromHR}`);
  // 判定：明确是我方 → 跳过；不明确时若有未读 → 当作 HR 新消息
  if (panel && panel.lastFromHR === false) {
    log('  最新一条是我方所发，跳过。');
    return { handled: false, reason: 'last-from-self' };
  }
  const hasNew = (panel && panel.lastFromHR === true) || (convo.unread > 0);
  if (!hasNew) {
    log('  无 HR 新消息迹象，跳过。');
    return { handled: false, reason: 'no-new' };
  }

  // c. 台账去重
  const hit = findLedgerEntry(ledger, convo);
  if (hit && resumeWasSent(hit.jobId, hit.rec)) {
    log(`  台账显示该岗位已发过简历（jobId=${hit.jobId}），跳过。`);
    return { handled: false, reason: 'already-sent' };
  }

  if (dryRun) {
    log('  [dry-run] 这里会上传附件简历并补一句话。');
    return { handled: true, dryRun: true };
  }

  // d. 上传附件简历
  const resumePath = profile.resumePath;
  if (!resumePath || !fs.existsSync(resumePath)) {
    warn(`  简历文件不存在：${resumePath}，跳过该会话。`);
    return { handled: false, reason: 'resume-missing' };
  }

  // 优先 selector：pdf 优先，退化到任意 file input
  const selector = "input[type='file'][accept*='pdf'], input[type='file']";

  // 若当前没有 file input，先点"发文件/附件"图标再定位
  let hasInput = await evaluate(send, JS_HAS_FILE_INPUT);
  if (!hasInput) {
    log('  未发现 file input，尝试点击"发文件/附件"图标…');
    const icon = await evaluate(send, JS_FIND_ATTACH_ICON);
    if (icon) {
      await clickAt(send, icon.x, icon.y);
      await sleep(rand(600, 1200));
      hasInput = await evaluate(send, JS_HAS_FILE_INPUT);
    }
  }
  if (!hasInput) {
    warn('  仍未找到 file input，无法上传，跳过。');
    return { handled: false, reason: 'no-file-input' };
  }

  try {
    await uploadFiles(send, selector, [resumePath]);
    log(`  已通过 DOM.setFileInputFiles 设置附件：${path.basename(resumePath)}`);
  } catch (e) {
    warn(`  上传附件失败：${e.message}`);
    return { handled: false, reason: 'upload-fail' };
  }
  await sleep(rand(1200, 2000));

  // e. 处理"发送/确认"按钮（部分场景 BOSS 会弹确认或直接发出）
  const btn = await evaluate(send, JS_FIND_SEND_BTN);
  if (btn) {
    log(`  点击发送/确认按钮：${btn.text || '(无文字)'} @(${btn.x},${btn.y})`);
    await clickAt(send, btn.x, btn.y);
    await sleep(rand(800, 1500));
  }

  // f. 可选：补一句说明。BOSS 2026-11 改版后存在新（弹窗 textarea）/旧（contenteditable）两种聊天输入框：
  //    1) 弹窗 textarea.input-area：Input.insertText 无效，必须用原生 setter 写值 + dispatch input，发送用 JS click .send-message；
  //    2) 旧 .chat-input[contenteditable]：沿用 insertText，但发送改为点 .btn-send（带"发送"文字），输入后先 dispatch input 激活按钮。
  try {
    // 先探测当前是哪种聊天形态
    const hasPopup = await evaluate(send, `!!document.querySelector('textarea.input-area')`);
    if (hasPopup) {
      // 新弹窗：原生 setter 写值 + 派发 input/change，再 JS click 发送按钮（参考 apply.mjs 的 setPopupText / clickPopupSend）
      const written = await evaluate(send, `(() => {
        const ta = document.querySelector('textarea.input-area');
        if (!ta) return -1;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, '这是我的简历，请您查收~');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.dispatchEvent(new Event('change', { bubbles: true }));
        return ta.value.length;
      })()`);
      if (typeof written === 'number' && written >= 5) {
        await sleep(rand(300, 600));
        const clicked = await evaluate(send, `(() => {
          const sb = document.querySelector('.send-message');
          if (!sb || /disable/.test(String(sb.className))) return false;
          sb.click();
          return true;
        })()`);
        if (clicked) {
          log('  已通过弹窗 textarea + .send-message 补发说明文字。');
        } else {
          warn('  弹窗发送按钮 .send-message 不可用（可能处于禁用态），补充说明未发出（附件已上传，不影响主流程）');
        }
      } else {
        warn('  弹窗 textarea 写值失败，补充说明未发出（附件已上传，不影响主流程）');
      }
      await sleep(rand(600, 1200));
    } else {
      // 旧聊天页：contenteditable 输入框
      const input = await evaluate(send, `(() => {
        const el = document.querySelector('div.chat-input[contenteditable="true"], .chat-input[contenteditable]');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 4 || r.height <= 0) return null;
        return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2) };
      })()`);
      if (input) {
        await clickAt(send, input.x, input.y);
        await sleep(rand(300, 600));
        await insertText(send, '这是我的简历，请您查收~');
        await sleep(rand(200, 400));
        // insertText 不一定触发框架监听，补 dispatch input 激活"发送"按钮
        await evaluate(send, `(() => {
          const el = document.querySelector('div.chat-input[contenteditable="true"], .chat-input[contenteditable]');
          if (!el) return false;
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
          return true;
        })()`);
        await sleep(rand(300, 600));
        // 定位 .btn-send（带"发送"文字）的真实坐标，用坐标点击发送（el.click() 对该按钮无效）
        const sendBtn = await evaluate(send, `(() => {
          const cands = Array.from(document.querySelectorAll('.btn-send'));
          const el = cands.find(e => {
            const r = e.getBoundingClientRect();
            if (!r || r.width < 20 || r.height < 16) return false;
            const t = (e.innerText || e.textContent || '').trim();
            return /发送/.test(t);
          }) || cands.find(e => {
            const r = e.getBoundingClientRect();
            return r && r.width >= 20 && r.height >= 16;
          });
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2),
                   text: (el.innerText || el.textContent || '').trim() };
        })()`);
        if (sendBtn) {
          log(`  点击旧版发送按钮 .btn-send：${sendBtn.text || '(无文字)'} @(${sendBtn.x},${sendBtn.y})`);
          await clickAt(send, sendBtn.x, sendBtn.y);
        } else {
          // 没找到发送按钮时退回 Enter 兜底
          warn('  未找到 .btn-send 按钮，退回 Enter 发送');
          await pressEnter(send);
        }
        await sleep(rand(600, 1200));
      } else {
        warn('  未找到聊天输入框，跳过补充说明（附件已上传，不影响主流程）');
      }
    }
  } catch (e) {
    warn(`  补一句话失败（不阻断主流程）：${e.message}`);
  }

  // g. 验证附件是否真的发出去了：右侧面板应出现附件卡片/文件名。
  //    只有验证通过才标 resume_sent，否则保持未标记，下轮可重试，绝不误标。
  const sentProof = await evaluate(send, `(() => {
    const vw = window.innerWidth;
    const nodes = Array.from(document.querySelectorAll('[class*="file"], [class*="attach"], [class*="message"], [class*="bubble"]'));
    const hit = nodes.some(el => {
      const r = el.getBoundingClientRect();
      if (!r || r.left <= 320) return false;
      const t = (el.innerText || el.textContent || '');
      return t.includes('.pdf') || t.includes('简历') || t.includes('附件');
    });
    return !!hit;
  })()`);
  if (!sentProof) {
    warn('  未在右侧面板检测到附件/简历消息，暂不标记 resume_sent（可能未真正发出，请人工核实）');
    return { handled: false, reason: 'send-unverified' };
  }

  // h. 验证通过，更新台账
  const nowIso = new Date().toISOString();
  if (hit) {
    hit.rec.stage = 'resume_sent';
    hit.rec.resumeAt = nowIso;
    if (!hit.rec.company && convo.name) hit.rec.company = convo.name;
    if (!hit.rec.jobName && convo.jobTitle) hit.rec.jobName = convo.jobTitle;
  } else {
    // 台账里没有 → 新建一条占位记录，避免后续重复发
    const stubId = `chat:${convo.name || 'unknown'}:${convo.jobTitle || ''}`.replace(/\s+/g, '_');
    ledger.applied[stubId] = {
      jobName: convo.jobTitle || '',
      company: convo.name || '',
      city: '',
      salary: '',
      at: nowIso,
      resumeAt: nowIso,
      stage: 'resume_sent',
      source: 'reply.mjs',
    };
  }
  const jobId = hit?.jobId || `chat:${convo.name || 'unknown'}:${convo.jobTitle || ''}`.replace(/\s+/g, '_');
  const rec = ledger.applied[jobId]; // 上面的内存发送证据必须先于写库保存。
  const job = { ...rec, jobId };
  const note = 'reply.mjs 已验证右侧附件消息';
  try {
    saveLedger(jobId, job, note);
  } catch (error) {
    rec.pending = true;
    warn(`  附件已确认发出，但写库失败：${error.message}；禁止自动重发，待人工核实。`);
    try { appendPending(jobId, job, note, error); }
    catch (journalError) { warn(`  待核实证据写入也失败：${journalError.message}`); }
    process.exitCode = 1;
    return { handled: true, stop: true, reason: 'sent-ledger-failed' };
  }
  log(`  台账已更新 stage=resume_sent。`);
  return { handled: true };
}

// ─────────────────────────────────────────────────────────────
// 单轮
// ─────────────────────────────────────────────────────────────
async function runOnce(send, profile, opts) {
  // 安全校验（进入聊天页前后各做一次）
  let reason = await hitSafety(send);
  if (reason) { warn('命中安全校验，停止本轮：' + reason); return { stop: true, processed: 0 }; }

  log(`打开消息页：${CHAT_URL}`);
  await gotoPage(send, CHAT_URL, { minLen: 400, timeoutMs: 30000 });
  await sleep(rand(1200, 2200));

  reason = await hitSafety(send);
  if (reason) { warn('命中安全校验，停止本轮：' + reason); return { stop: true, processed: 0 }; }

  // 扫描会话
  const convos = (await evaluate(send, JS_SCAN_CONVERSATIONS)) || [];
  log(`扫描完成：发现 ${convos.length} 个可能有新回复的会话。`);
  if (!convos.length) return { stop: false, processed: 0 };

  const ledger = loadLedger();
  let processed = 0;

  for (const c of convos) {
    // 每个会话处理前再做一次安全校验，防止处理中触发风控
    reason = await hitSafety(send);
    if (reason) { warn('处理过程中命中安全校验，立即停止：' + reason); return { stop: true, processed }; }

    try {
      const r = await handleConversation(send, c, ledger, profile, opts.dryRun);
      if (r.handled) processed++;
      if (r.stop) return { stop: true, processed, reason: r.reason };
    } catch (e) {
      warn(`处理会话「${c.name}」出错：${e.message}`);
    }
    // 会话之间也保持拟人节奏
    await sleep(rand(1500, 3000));
  }

  return { stop: false, processed };
}

// ─────────────────────────────────────────────────────────────
// 主
// ─────────────────────────────────────────────────────────────
async function main() {
  const args = parseArgs(process.argv);
  openDb(); // 先保护/迁移旧JSON，任何数据库错误都必须早于浏览器操作。
  let close;
  try {
  loadLedger(); // 同时验证独立待核实日志，损坏证据不得静默绕过。
  const profile = readJson(PROFILE, null);
  if (!profile || !profile.resumePath) {
    console.error(`[reply] 读取 profile 失败或缺 resumePath：${PROFILE}`);
    process.exitCode = 2;
    return;
  }

  log(`连接 CDP 端口 ${args.port}…`);
  // 自动拉起专用 Edge（~/.boss-apply/edge-profile），靠 cookie 备份恢复登录态。
  await ensureEdge({ port: args.port });
  const connection = await connectCDP(args.port);
  const send = connection.send;
  close = connection.close;

  let exitCode = 0;
  try {
    // 1. 登录预检
    const login = await checkLogin(send);
    if (!login || !login.loggedIn) {
      warn(`未登录或登录态失效（url=${login?.url}），退出码 1。`);
      process.exitCode = 1;
      return;
    }
    log(`已登录：${login.url}`);

    const opts = { dryRun: false };

    if (args.once) {
      const r = await runOnce(send, profile, opts);
      log(`本轮结束，处理回复 ${r.processed} 个。${r.stop ? '（命中安全校验）' : ''}`);
      if (r.stop) exitCode = 3;
    } else {
      log(`开始循环监测，间隔 ${args.interval}s。Ctrl+C 退出。`);
      // 循环：命中安全校验就退出
      for (;;) {
        const r = await runOnce(send, profile, opts);
        log(`本轮结束，处理回复 ${r.processed} 个。${r.stop ? '（命中安全校验，退出循环）' : ''}`);
        if (r.stop) { exitCode = 3; break; }
        await sleep(args.interval * 1000);
      }
    }
  } catch (e) {
    console.error('[reply] 运行异常：', e);
    exitCode = exitCode || 1;
  }
  process.exitCode = process.exitCode || exitCode;
  } finally {
    try { if (close) await close(); } finally { closeDb(); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch(e => { console.error('[reply] 顶层异常：', e); process.exitCode = 1; });
}
