/**
 * cdp.mjs — boss-apply 的 CDP 底座（自包含，零第三方依赖）。
 *
 * 反爬硬约束（违反会被 BOSS 清空页面/风控）：
 *  - 只用 Page / Runtime / Input / DOM 四个域；
 *  - 禁止 Debugger、isolated worlds、任何 MCP browser 桥；
 *  - 点击方式按控件分裂：普通链接用 JS el.click()；旧版 .btn-send 用真实坐标
 *    Input.dispatchMouseEvent（JS click 无效）；新版 .send-message / 弹窗 .btn btn-sure 用 JS click（坐标无效）。
 *    改动前必须实测，详见 references/pitfalls.md 的点击矩阵；
 *  - contenteditable 输入用 Input.insertText（dispatchKeyEvent char 对 contenteditable 无效）。
 *
 * 运行环境：Windows + 本机 Microsoft Edge（--remote-debugging-port=9222），Node ≥ 22。
 */
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { restoreCookies, saveCookies } from './session.mjs';

export const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export const rand = (a, b) => a + Math.random() * (b - a);

/** 个人数据目录：与代码分离，避免升级 skill 时抹掉。 */
export const DATA_DIR = path.join(os.homedir(), '.boss-apply');
export function dataPath(...p) { return path.join(DATA_DIR, ...p); }

export function loadProfile() {
  const f = dataPath('profile.json');
  if (!fs.existsSync(f)) {
    throw new Error(`找不到画像 ${f}\n请把 skill 的 assets/profile.json 复制到该路径并确认内容。`);
  }
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

// ---------------------------------------------------------------- CDP 客户端

/**
 * 连接已带调试端口运行的 Edge。
 * 选第一个真实 http(s) 页面作为操作目标；连接返回底层 send。
 */
export async function connectCDP(port = 9222) {
  const base = `http://127.0.0.1:${port}`;
  let list;
  try {
    list = await (await fetch(`${base}/json/list`)).json();
  } catch {
    throw new Error(
      `CDP ${port} 不可达。请先启动带调试端口的 Edge：\n` +
      `  & "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" \` +\n` +
      `    --remote-debugging-port=${port} --user-data-dir="<你的日常Edge profile 或独立目录>"`
    );
  }
  const pages = list.filter(t => t.type === 'page');
  const page = pages.find(t => /^https?:/.test(t.url))
    || pages.find(t => t.url === 'about:blank')
    || pages[0];
  if (!page) throw new Error(`端口 ${port} 上没有可用的 page target`);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();

  ws.onmessage = ev => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const { resolve, reject, timer } = pending.get(m.id);
      pending.delete(m.id);
      clearTimeout(timer);
      m.error ? reject(new Error(m.error.message)) : resolve(m.result);
    }
  };

  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error('websocket 连接失败'));
    setTimeout(() => rej(new Error('websocket 连接超时')), 10000);
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        if (pending.has(id)) { pending.delete(id); reject(new Error(`CDP 超时: ${method}`)); }
      }, 30000);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });

  return { send, close: () => { try { ws.close(); } catch {} } };
}

/** Runtime.evaluate 封装：返回 value，抛页面异常。 */
export async function evaluate(send, expression) {
  const res = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res.exceptionDetails) {
    throw new Error(`页面脚本异常: ${res.exceptionDetails.text || res.exceptionDetails.exception?.description || 'unknown'}`);
  }
  return res.result?.value;
}

/** 导航并等正文长度达标；轮询而非依赖 load 事件（SPA 不触发）。 */
export async function gotoPage(send, url, { minLen = 400, timeoutMs = 30000 } = {}) {
  await send('Page.navigate', { url });
  const deadline = Date.now() + timeoutMs;
  let last = { url: '', len: -1 };
  while (Date.now() < deadline) {
    await sleep(400);
    try {
      const raw = await evaluate(send, `JSON.stringify({url: location.href, len: document.body?document.body.innerText.length:-1})`);
      last = JSON.parse(raw);
    } catch { continue; }
    // 命中安全校验立即抛出让上层接管，不再继续自动操作
    if (/\/(security-check|verify-slider)/.test(last.url)) {
      const err = new Error(`SECURITY_CHECK: ${last.url}`);
      err.code = 'SECURITY_CHECK';
      throw err;
    }
    if (last.len >= minLen) { await sleep(rand(300, 700)); return last; }
  }
  throw new Error(`导航未完成: ${last.url} (bodyLen=${last.len})`);
}

/** 拟人真实坐标点击：先移近→移到目标→按下→抬起，带随机节奏。 */
export async function clickAt(send, x, y) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x - rand(20, 60), y: y - rand(15, 45), button: 'none', buttons: 0 });
  await sleep(rand(60, 150));
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
  await sleep(rand(100, 250));
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(rand(50, 120));
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
}

/** 分段拟人输入到已聚焦的 contenteditable。换行用 Ctrl+Enter（BOSS 换行快捷键）。 */
export async function insertText(send, text) {
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let pos = 0;
    while (pos < line.length) {
      const chunk = Math.min(line.length - pos, Math.floor(rand(8, 20)));
      await send('Input.insertText', { text: line.slice(pos, pos + chunk) });
      pos += chunk;
      await sleep(rand(120, 380));
    }
    if (i < lines.length - 1) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 2 });
      await sleep(rand(40, 90));
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 2 });
      await sleep(rand(150, 350));
    }
  }
  await sleep(rand(500, 900));
}

/** Enter 发送消息。 */
export async function pressEnter(send) {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await sleep(rand(60, 110));
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
}

/**
 * 上传附件：BOSS 聊天"发文件"底层是 <input type=file>，
 * 用 DOM.setFileInputFiles 直接设置路径即可触发上传，无需系统文件对话框。
 */
export async function uploadFiles(send, selector, absPaths) {
  await send('DOM.enable');
  const doc = await send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
  if (!nodeId) throw new Error(`找不到文件输入框: ${selector}（可能需先点"发文件/附件"图标）`);
  await send('DOM.setFileInputFiles', { files: absPaths, nodeId });
}

/**
 * 登录预检（带登录态持久化）：
 *  1) 先用本地 cookies.json 回填 cookie（profile 被清也能救回来）；
 *  2) 开首页判断是否已登录；
 *  3) 已登录则把最新 cookie 备份到本地，供下次恢复。
 */
export async function checkLogin(send) {
  // 1) 恢复备份的 cookie（失败不阻断，仅忽略）
  let restored = 0;
  try {
    const r = await restoreCookies(send);
    restored = r.restored || 0;
  } catch { /* cookie 恢复失败不影响后续判断 */ }

  try {
    await gotoPage(send, 'https://www.zhipin.com/', { minLen: 200, timeoutMs: 20000 });
  } catch (e) {
    return { loggedIn: false, url: '', reason: e.message, restored };
  }
  const raw = await evaluate(send, `JSON.stringify({
    url: location.href,
    needLogin: /登录|扫码登录|立即登录/.test(document.body ? document.body.innerText.slice(0,3000) : '')
      && !/我的|消息|简历/.test(document.body ? document.body.innerText : '')
  })`);
  const r = JSON.parse(raw);
  const loggedIn = !r.needLogin && !/login/.test(r.url);

  // 3) 已登录 → 刷新 cookie 备份
  let saved = 0;
  if (loggedIn) {
    try {
      const s = await saveCookies(send);
      saved = s.saved || 0;
    } catch { /* 备份失败不影响本次投递 */ }
  }
  return { loggedIn, url: r.url, restored, saved };
}
