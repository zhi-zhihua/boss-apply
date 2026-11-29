#!/usr/bin/env node
/**
 * login.mjs — 一次性登录 + 登录态固定。
 *
 * 做三件事：
 *  1) 用**专用 profile**（~/.boss-apply/edge-profile）启动带调试端口的 Edge，
 *     与日常 Edge 完全隔离，之后一直复用这个登录态；
 *  2) 打开 BOSS直聘，等你扫码登录（有备份 cookie 时会先自动回填，可能无需再扫）；
 *  3) 登录成功后把 cookie 备份到 ~/.boss-apply/cookies.json。
 *
 * 用法：
 *   node login.mjs                 # 启动并等待登录（默认最多等 10 分钟）
 *   node login.mjs --timeout 300   # 自定义等待秒数
 *   node login.mjs --status        # 只查看当前登录态与备份信息
 *   node login.mjs --port 9222
 */
import {
  ensureEdge, cdpAlive, saveCookies, restoreCookies,
  cookieFileInfo, PROFILE_DIR, COOKIE_FILE, DEFAULT_PORT, sleep,
} from './session.mjs';
import { connectCDP, evaluate, gotoPage, checkLogin } from './cdp.mjs';

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def;
};
const has = (name) => argv.includes(name);

const PORT = Number(opt('--port', DEFAULT_PORT));
const TIMEOUT_S = Number(opt('--timeout', 600));

function fmtTime(iso) {
  if (!iso) return '未知';
  try { return new Date(iso).toLocaleString('zh-CN', { hour12: false }); } catch { return iso; }
}

async function main() {
  // --status：只看状态
  if (has('--status')) {
    console.log('=== 登录态状态 ===');
    console.log(`专用 profile：${PROFILE_DIR}  (${(await import('node:fs')).existsSync(PROFILE_DIR) ? '已创建' : '未创建'})`);
    const info = cookieFileInfo();
    console.log(info
      ? `Cookie 备份：${info.count} 条，备份时间 ${fmtTime(info.at)}`
      : 'Cookie 备份：无（还没成功登录过）');
    console.log(`CDP ${PORT}：${(await cdpAlive(PORT)) ? '可用' : '未启动'}`);
    if (await cdpAlive(PORT)) {
      const { send, close } = await connectCDP(PORT);
      try {
        const r = await checkLogin(send);
        console.log(`当前登录态：${r.loggedIn ? '✅ 已登录' : '❌ 未登录'}（${r.url || '—'}）`);
        if (r.loggedIn) console.log(`已刷新 Cookie 备份：${r.saved || 0} 条`);
      } finally { close(); }
    }
    return;
  }

  console.log('=== BOSS直聘 登录态固定 ===');
  console.log(`专用 profile：${PROFILE_DIR}`);
  console.log(`Cookie 备份：${COOKIE_FILE}\n`);

  // 1) 起专用 Edge
  const e = await ensureEdge({ port: PORT, url: 'https://www.zhipin.com/' });
  console.log(e.launched ? `已启动专用 Edge（端口 ${PORT}）` : `复用已在运行的 Edge（端口 ${PORT}）`);

  const { send, close } = await connectCDP(PORT);
  try {
    // 2) 先尝试回填 cookie
    const r0 = await restoreCookies(send);
    if (r0.restored) console.log(`已回填 ${r0.restored} 条历史 cookie，尝试免登录…`);

    // 3) 检查是否已登录
    let st = await checkLogin(send);
    if (st.loggedIn) {
      console.log(`\n✅ 已经是登录状态，无需扫码。`);
      console.log(`已备份 cookie ${st.saved || 0} 条到 ${COOKIE_FILE}`);
      console.log('\n以后直接跑投递脚本即可，不用再登录。');
      return;
    }

    // 4) 需要登录：提示用户扫码
    await gotoPage(send, 'https://www.zhipin.com/', { minLen: 200, timeoutMs: 20000 }).catch(() => {});
    console.log('\n⚠️  当前未登录。请在弹出的 Edge 窗口里点右上角「登录/注册」扫码登录。');
    console.log(`（最多等待 ${TIMEOUT_S} 秒，登录成功后本脚本会自动保存登录态）\n`);

    const deadline = Date.now() + TIMEOUT_S * 1000;
    let lastTick = 0;
    while (Date.now() < deadline) {
      await sleep(4000);
      const secs = Math.round((deadline - Date.now()) / 1000);
      if (Date.now() - lastTick > 20000) {
        lastTick = Date.now();
        process.stdout.write(`  等待登录中… 剩余 ${secs}s\r`);
      }
      const probe = await evaluate(send, `JSON.stringify({
        url: location.href,
        logged: !/登录|扫码登录|立即登录/.test((document.body?document.body.innerText:'').slice(0,3000))
               && /我的|消息|简历/.test(document.body?document.body.innerText:''),
        nick: (() => { const m = (document.body?document.body.innerText:'').match(/(?:消息|简历)\\s*\\|?\\s*\\n?([\\u4e00-\\u9fa5]{2,4})/); return m ? m[1] : null; })()
      })`).catch(() => null);
      if (!probe) continue;
      const p = JSON.parse(probe);
      if (p.logged) {
        console.log(`\n\n✅ 登录成功${p.nick ? `（${p.nick}）` : ''}，正在备份登录态…`);
        const s = await saveCookies(send);
        console.log(`已保存 ${s.saved} 条 cookie → ${s.file}`);
        console.log('\n以后直接跑投递脚本即可，不用再登录。');
        console.log('提示：BOSS 平台若强制会话失效，再跑一次 `node login.mjs` 补登即可。');
        return;
      }
    }
    console.log(`\n\n❌ ${TIMEOUT_S}s 内未检测到登录。请确认已完成扫码后重新运行：node login.mjs`);
    process.exitCode = 1;
  } finally {
    close();
  }
}

main().catch((err) => {
  console.error(`失败：${err.message}`);
  process.exitCode = 1;
});
