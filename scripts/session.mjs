/**
 * session.mjs — BOSS直聘 登录态持久化。
 *
 * 思路（三层保险）：
 *  1) 专用浏览器 profile：固定 `~/.boss-apply/edge-profile`，与日常 Edge 完全隔离，
 *     不会被日常浏览、清理缓存、切换账号影响；
 *  2) Cookie 备份：登录成功后把 zhipin.com 的 cookie 存到 `~/.boss-apply/cookies.json`；
 *  3) Cookie 恢复：每次启动前自动 setCookies 回填，profile 万一被清也能救回来。
 *
 * 注意：BOSS 平台侧可能强制会话失效（安全策略），那种情况仍需重新扫码一次，
 *       这是平台行为，任何本地手段都无法绕过。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DATA_DIR = path.join(os.homedir(), '.boss-apply');
export const PROFILE_DIR = path.join(DATA_DIR, 'edge-profile');
export const COOKIE_FILE = path.join(DATA_DIR, 'cookies.json');
export const DEFAULT_PORT = Number(process.env.EDGE_CDP_PORT || 9222);

const EDGE_CANDIDATES = [
  `${process.env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`,
  `${process.env['ProgramFiles']}\\Microsoft\\Edge\\Application\\msedge.exe`,
  `${process.env['LOCALAPPDATA']}\\Microsoft\\Edge\\Application\\msedge.exe`,
];

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function edgePath() {
  for (const p of EDGE_CANDIDATES) if (p && fs.existsSync(p)) return p;
  throw new Error('找不到 msedge.exe，请确认已安装 Microsoft Edge');
}

/** CDP 端口是否可用。 */
export async function cdpAlive(port = DEFAULT_PORT) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`);
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * 确保有一个带调试端口、使用专用 profile 的 Edge 在运行。
 * 已在运行则直接复用，不重复启动、不影响日常 Edge。
 */
export async function ensureEdge({ port = DEFAULT_PORT, url = 'https://www.zhipin.com/', waitMs = 25000 } = {}) {
  if (await cdpAlive(port)) return { launched: false, port };

  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const exe = edgePath();
  const child = spawn(exe, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msEdgeSidebarV2',
    url,
  ], { detached: true, stdio: 'ignore' });
  child.unref();

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await cdpAlive(port)) return { launched: true, port, profile: PROFILE_DIR };
    await sleep(500);
  }
  throw new Error(`Edge 在 ${waitMs}ms 内未打开调试端口 ${port}`);
}

// ------------------------------------------------------------------ cookies

/** 把 zhipin.com 的 cookie 备份到本地文件。 */
export async function saveCookies(send) {
  await send('Network.enable');
  const { cookies } = await send('Network.getAllCookies');
  const keep = (cookies || []).filter((c) => /zhipin\.com$/i.test(c.domain) || /\.zhipin\.com$/i.test(c.domain));
  if (!keep.length) return { saved: 0 };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(COOKIE_FILE, JSON.stringify({ at: new Date().toISOString(), cookies: keep }, null, 2), 'utf8');
  return { saved: keep.length, file: COOKIE_FILE };
}

/** 从本地文件恢复 cookie；文件不存在或无有效 cookie 返回 0。 */
export async function restoreCookies(send) {
  if (!fs.existsSync(COOKIE_FILE)) return { restored: 0 };
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf8'));
  } catch {
    return { restored: 0, error: 'cookies.json 解析失败' };
  }
  const list = (payload.cookies || []).filter((c) => c && c.name && c.domain);
  if (!list.length) return { restored: 0 };

  await send('Network.enable');
  // 只回填仍有效的 cookie（expires <= 0 表示会话 cookie，也一并回填）
  const now = Date.now() / 1000;
  const valid = list.filter((c) => !c.expires || c.expires <= 0 || c.expires > now);
  if (!valid.length) return { restored: 0, expired: list.length };

  const cookies = valid.map((c) => {
    const o = {
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      secure: !!c.secure,
      httpOnly: !!c.httpOnly,
    };
    if (c.expires && c.expires > 0) o.expires = c.expires;
    if (c.sameSite && ['Strict', 'Lax', 'None'].includes(c.sameSite)) o.sameSite = c.sameSite;
    return o;
  });
  await send('Network.setCookies', { cookies });
  return { restored: cookies.length, file: COOKIE_FILE };
}

export function cookieFileInfo() {
  if (!fs.existsSync(COOKIE_FILE)) return null;
  try {
    const p = JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf8'));
    return { at: p.at, count: (p.cookies || []).length, file: COOKIE_FILE };
  } catch {
    return { error: 'cookies.json 无法解析', file: COOKIE_FILE };
  }
}
