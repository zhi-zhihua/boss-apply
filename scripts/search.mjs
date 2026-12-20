import { connectCDP, evaluate, gotoPage, checkLogin, sleep, rand } from './cdp.mjs';
import { ensureEdge } from './session.mjs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// BOSS直聘搜索脚本：只读取 DOM，不主动点击或提交任何内容。
// 反爬原则：沿用登录中的 Edge，不启用 Debugger，不做自动滑块验证。

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ASSETS_DIR = path.resolve(__dirname, '..', 'assets');
const OUT_DIR = path.join(homedir(), '.boss-apply', 'out');
const DATA_DIR = path.join(homedir(), '.boss-apply');

// 个人画像优先读数据目录（用户可改），不存在再回退代码目录模板。
async function readProfile() {
  const dataProfile = path.join(DATA_DIR, 'profile.json');
  const file = existsSync(dataProfile) ? dataProfile : path.join(ASSETS_DIR, 'profile.json');
  return JSON.parse(await readFile(file, 'utf8'));
}
const SECURITY_PATH = /\/(?:security-check|verify-slider)(?:[/?#]|$)/;
// 薪资格式（Node 侧用于详情/列表薪资合并时的合理性校验）。
const SALARY_PATTERN = /(?:\d+(?:\.\d+)?\s*[-~–—至]\s*\d+(?:\.\d+)?\s*[KkＫｋ](?:\s*[·•]\s*\d+\s*薪)?|\d+\s*[-~–—至]\s*\d+\s*元\s*\/\s*(?:月|天|时)|薪资面议)/;

// 岗位性质过滤：BOSS 搜索"质检员/品控"时，工厂直招与劳务中介会占据结果页大半，
// 这类岗位（包吃住/日结/坐班长白班/计件）与"质量工程/质量体系/QA 管理"方向完全错配，
// 必须在候选池阶段剔除——否则它们会占满 --limit 名额，把真正的质量岗挤掉。
// 规则可通过 profile.jobFilter 覆盖，或用 --no-filter 关闭、--require 追加岗位名必需词。
// 注意：不把"包住""提供宿舍"列为黑名单——正规药企/半导体厂的 QA 岗也常写包住，属福利而非进厂特征。
const DEFAULT_TITLE_BLOCK = [
  '包吃住', '当天安排', '不体检', '免体检', '日结', '日/结', '元/时', '元/天', '元/小时',
  '坐班', '坐岗', '长白班', '急招', '直招', '小时工', '普工', '包装工', '操作工',
  '临时工', '可短期', '长期短期', '月收入', '拎包入住', '计件',
  // 工厂招工广告词（实测「爆单！蜘蛛侠玩具质检岗位26/h满18可带手机」这类会漏网）
  '爆单', '满18', '满16', '可带手机', '空调车间', '日薪', '周结', '月结', '包进',
  '/h', '/H', '元/h', '元/H', '元/时', '/小时',
];
const DEFAULT_COMPANY_BLOCK = ['人力资源', '企业管理', '人才', '劳务', '人力', '外包', '企业服务'];

function buildFilter(profile, options) {
  if (options.noFilter) return null;
  const custom = (profile && profile.jobFilter) || {};
  const titleBlock = Array.isArray(custom.titleBlock) && custom.titleBlock.length
    ? custom.titleBlock.map(String)
    : DEFAULT_TITLE_BLOCK;
  const companyBlock = Array.isArray(custom.companyBlock) && custom.companyBlock.length
    ? custom.companyBlock.map(String)
    : DEFAULT_COMPANY_BLOCK;
  const titleRequire = options.require
    ? String(options.require).split(/[,，\s]+/).map((word) => word.trim()).filter(Boolean)
    : [];
  // 用户级岗位名排除（profile.excludeTitles 或 profile.jobFilter.excludeTitles）：
  // 整词方向级排除，如「质检员」全为进厂岗（2026-12-03 用户决定）。
  // 与 titleBlock（广告词黑名单）分开，便于随时增删而不动默认规则。
  const excludeRaw = (Array.isArray(custom.excludeTitles) && custom.excludeTitles.length)
    ? custom.excludeTitles
    : (Array.isArray(profile && profile.excludeTitles) ? profile.excludeTitles : []);
  const excludeTitles = excludeRaw.map(String).filter(Boolean);
  return { titleBlock, companyBlock, titleRequire, excludeTitles };
}

// 返回空串表示放行；否则返回剔除原因（写进日志，便于用户核对是否误伤）。
function blockedReason(job, filter) {
  if (!filter) return '';
  const title = String(job.jobName || '');
  const company = String(job.company || '');
  for (const word of filter.titleBlock) {
    if (title.includes(word)) return `岗位名含"${word}"`;
  }
  for (const word of filter.companyBlock) {
    if (company.includes(word)) return `公司名含"${word}"`;
  }
  for (const word of filter.excludeTitles || []) {
    if (title === word || title.includes(word)) return `用户排除岗位"${word}"`;
  }
  if (filter.titleRequire.length && !filter.titleRequire.some((word) => title.includes(word))) {
    return `岗位名不含必需词(${filter.titleRequire.join('/')})`;
  }
  return '';
}

// 将浏览器端 DOM 抓取逻辑转成字符串，保持 evaluate 的 returnByValue 用法。
const browserFunction = (fn, ...args) => `(${fn.toString()})(${args.map((arg) => JSON.stringify(arg)).join(',')})`;

// 浏览器端：等待正文出现，或识别出安全校验后提前返回。
const waitForBodyText = async ({ minLen, timeoutMs }) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const href = window.location.href;
    if (/\/(?:security-check|verify-slider)(?:[/?#]|$)/.test(href)) {
      return { href, security: true, len: 0, text: '' };
    }
    const text = (document.body && document.body.innerText) || '';
    if (text.length >= minLen) return { href, security: false, len: text.length, text };
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const text = (document.body && document.body.innerText) || '';
  return { href: window.location.href, security: false, len: text.length, text };
};

// 浏览器端：抓搜索列表。优先使用契约类名，类名变化时按链接、薪资文本兜底。
const scrapeCards = (city) => {
  const normalize = (text) => (text || '').replace(/\s+/g, ' ').trim();
  const firstText = (root, selectors) => {
    for (const selector of selectors) {
      const node = root.querySelector(selector);
      const text = normalize(node && node.textContent);
      if (text) return text;
    }
    return '';
  };
  const pickText = (root, selectors, pattern, reject) => {
    const named = firstText(root, selectors);
    if (named && (!pattern || pattern.test(named)) && (!reject || !reject.test(named))) return named;
    // 类名不可靠时按可见文本特征定位，避免把公司名、标签误当成薪资。
    const nodes = [...root.querySelectorAll('span,div,p')];
    for (const node of nodes) {
      const text = normalize(node.textContent);
      if (!text || text.length > 100 || !pattern || !pattern.test(text)) continue;
      if (reject && reject.test(text)) continue;
      if ([...node.children].some((child) => pattern.test(normalize(child.textContent)))) continue;
      return text;
    }
    return '';
  };

  let cards = [...document.querySelectorAll('li.job-card-box')];
  if (!cards.length) cards = [...document.querySelectorAll('.job-card-wrapper, .job-card-container')];
  // 兜底：从职位详情链接向上找最近的列表卡片；若 BOSS 去掉 li，则保留链接容器。
  if (!cards.length) {
    cards = [...document.querySelectorAll('a[href*="/job_detail/"]')].map((link) =>
      link.closest('li') || link.closest('[class*="job-card"]') || link.parentElement || link,
    );
  }
  cards = [...new Set(cards)];
  const items = [];
  for (const card of cards) {
    const link = card.matches('a[href*="/job_detail/"]')
      ? card
      : card.querySelector('a[href*="/job_detail/"]');
    if (!link) continue;
    const href = link.href || link.getAttribute('href') || '';
    const match = href.match(/\/job_detail\/([A-Za-z0-9]+)\.html/);
    if (!match) continue;
    const jobId = match[1];
    let jobName = firstText(card, ['.job-name', '.job-title', '[class*="job-name"]']);
    if (!jobName) {
      jobName = normalize(link.getAttribute('aria-label') || link.getAttribute('title') || link.textContent);
      // 链接文字可能包含城市、薪资；优先取第一行作为职位名。
      jobName = jobName.split('\n')[0].trim();
    }
    const company = firstText(card, ['.boss-name', '.company-name', '[class*="company-name"]', '[class*="boss-name"]'])
      || pickText(card, [], /.+/, /(?:\d|K|k|薪|经验|学历)/);
    const salaryDesc = pickText(
      card,
      ['.salary', '.job-salary', '[class*="salary"]'],
      /(?:\d+(?:\.\d+)?\s*[KkＫｋ]|\d+\s*元\s*\/\s*(?:月|天|时)|薪资面议)/,
    );
    const spans = [...card.querySelectorAll('span')].map((node) => normalize(node.textContent)).filter(Boolean);
    let location = firstText(card, ['.company-location', '.job-area', '.job-location', '[class*="job-area"]']);
    if (!location.includes(city)) {
      // 工作区域通常只含“城市·区域”，按当前城市名做文本兜底。
      location = spans.find((text) => text.includes(city) && text.length < 60) || location;
    }
    // 无效卡片不进入后续统计、城市过滤和详情阶段。
    if (jobName) items.push({ jobId, jobName, company, location, salaryDesc });
  }
  return { href: window.location.href, items };
};

// 浏览器端：抓详情页。薪资、经验、学历先读类名，再按正文行解析。
const scrapeDetail = async ({ timeoutMs }) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (/\/(?:security-check|verify-slider)(?:[/?#]|$)/.test(window.location.href)) {
      return { href: window.location.href, security: true };
    }
    const text = (document.body && document.body.innerText) || '';
    const jd = document.querySelector('.job-sec-text') || document.querySelector('[class*="job-sec-text"]');
    if (text.length >= 200 && (jd || /职位描述|职位详情|岗位职责/.test(text))) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const href = window.location.href;
  if (/\/(?:security-check|verify-slider)(?:[/?#]|$)/.test(href)) return { href, security: true };
  const normalize = (text) => (text || '').replace(/\r/g, '').replace(/[ \t\u00a0]+/g, ' ').trim();
  const firstText = (selectors) => {
    for (const selector of selectors) {
      const node = document.querySelector(selector);
      const text = normalize(node && node.textContent);
      if (text) return text;
    }
    return '';
  };
  const text = (document.body && document.body.innerText) || '';
  const lines = text.split('\n').map((line) => normalize(line)).filter(Boolean);
  const salaryPattern = /(?:\d+(?:\.\d+)?\s*[-~–—至]\s*\d+(?:\.\d+)?\s*[KkＫｋ](?:\s*[·•]\s*\d+\s*薪)?|\d+\s*[-~–—至]\s*\d+\s*元\s*\/\s*(?:月|天|时)|薪资面议)/;
  let salaryDesc = firstText(['.salary', '.job-salary', '.info-primary .salary', '.job-banner .salary']);
  // 合理性校验：[class*="salary"] 会命中包含岗位标题的包裹层（salary == jobName 污染），
  // 类名文本必须匹配薪资格式才可用；行兜底只截取薪资片段，两者都失败则留空回退列表页值。
  if (!salaryPattern.test(salaryDesc)) {
    const m = firstText(['[class*="salary"]']).match(salaryPattern);
    if (m) salaryDesc = m[0];
  }
  if (!salaryPattern.test(salaryDesc)) {
    const line = lines.find((line) => salaryPattern.test(line) && line.length < 100);
    const m = line ? line.match(salaryPattern) : null;
    salaryDesc = m ? m[0] : '';
  }
  let address = firstText(['.location-address', '.job-location .location-address', '[class*="location-address"]']);
  if (!address) {
    const anchor = lines.findIndex((line) => /^(?:工作地址|工作地点|职位地址|地址)[:：]?$/.test(line));
    if (anchor >= 0) {
      address = lines.slice(anchor + 1).find((line) => line.length > 2 && !/^(?:职位描述|职位详情|岗位职责|公司介绍)/.test(line)) || '';
    }
    if (!address) {
      const inline = lines.find((line) => /^(?:工作地址|工作地点|职位地址|地址)[:：]/.test(line));
      address = inline ? inline.replace(/^(?:工作地址|工作地点|职位地址|地址)[:：]\s*/, '') : '';
    }
  }
  let jd = firstText(['.job-sec-text', '.job-detail-section .text', '[class*="job-sec-text"]']);
  if (!jd) {
    // 文本兜底：截取职位描述与公司/福利分界之间的正文，避免整页导航混入 JD。
    const start = lines.findIndex((line) => /^(?:职位描述|职位详情|岗位职责|工作职责|职位介绍)[:：]?$/.test(line));
    if (start >= 0) {
      const endMarkers = /^(?:公司介绍|公司简介|公司信息|公司福利|职位福利|福利待遇|工作地点|工作地址|工商信息|职位发布者)/;
      const collected = [];
      for (const line of lines.slice(start + 1)) {
        if (endMarkers.test(line)) break;
        collected.push(line);
      }
      jd = collected.join('\n');
    }
  }
  // 公司名：仅接受带 /gongsi/ 链接或明确公司容器的文本；类名兜底必须通过下述校验。
  // 已知坑：详情页岗位标题容器（.job-banner .info-primary .name）同样命中泛化的 .name/.company-name
  // 类选择器，盲取“第一个非空”会把岗位名塞进 company（company == jobName 污染，pitfalls.md 有记录）。
  //  1) 优先带公司链接的选择器（href 含 /gongsi/ 才可信），按特异性逐一取第一个通过校验的非空值；
  //  2) 纯类名兜底的文本不得等于岗位标题、不得匹配薪资格式、不得是地址/导航噪声，
  //     且需含“公司/集团/科技”等词或为纯 ASCII 品牌名，否则返回空——宁缺勿错。
  // 注意：companyNoise 必须先声明再使用（const 有 TDZ，顺序错误会在浏览器里抛 ReferenceError）。
  const companyNoise = /^(查看全部|更多|展开|收起|详情|首页|登录|注册|APP|下载|客服|反馈|关于|帮助|职级|职位|查看)$/;
  const jobTitle = firstText(['.job-banner .name', '.info-primary .name', '.job-banner [class*="job-name"]', 'h1']);
  const companyOk = (text) => !!text
    && (!jobTitle || text !== jobTitle)
    && !salaryPattern.test(text)
    && !/^(?:工作地址|工作地点|职位地址|地址)/.test(text)
    && !companyNoise.test(text);
  const gongsiCompany = firstText([
    '.company-info a[href*="/gongsi/"]',
    '.job-detail a[href*="/gongsi/"]',
    '.job-primary a[href*="/gongsi/"]',
    '.info-company a[href*="/gongsi/"]',
    'a[href*="/gongsi/"]',
  ]);
  let company = companyOk(gongsiCompany) ? gongsiCompany : '';
  if (!company) {
    const loose = firstText(['.company-info .name', '.job-banner .company-name', '.job-detail .company-name', '.company-name', '.company-info', '.info-company']);
    const looksCompany = /(公司|集团|科技|网络|信息|技术|有限|工作室|商行|厂|部|中心)$/.test(loose)
      || /^[A-Za-z][A-Za-z0-9 &.\-]{1,49}$/.test(loose);
    if (looksCompany && companyOk(loose)) company = loose;
  }
  // 经验/学历常与薪资同一行；用正则抽取，保留“经验不限”“应届”“学历不限”。
  const findExperience = () => {
    const nodeText = firstText(['.job-requirements', '.info-primary p', '.job-primary .info-primary p']);
    const source = `${nodeText}\n${text}`;
    const explicit = source.match(/(?:经验不限|在校\/应届|应届(?:生|毕业生)?|\d+\s*[-~–—至]\s*\d+\s*年|\d+\s*年(?:以上|以内)?|[一两三四五六七八九十]+年(?:以上|以内)?)/);
    return explicit ? explicit[0].replace(/\s+/g, '') : '';
  };
  const findDegree = () => {
    const nodeText = firstText(['.job-requirements', '.info-primary p', '.job-primary .info-primary p']);
    const source = `${nodeText}\n${text}`;
    const explicit = source.match(/(?:学历不限|初中|中专|中技|高中|大专|本科|硕士|博士|MBA|EMBA)/);
    return explicit ? explicit[0] : '';
  };
  return {
    href,
    security: false,
    company,
    address,
    jd: jd.slice(0, 3000),
    salaryDesc,
    experienceName: findExperience(),
    degreeName: findDegree(),
    text: text.slice(0, 20000),
  };
};

// 安全校验不做任何自动绕过，返回 false 让主流程立即停止。
async function ensureNotSecurity(send, stage) {
  const href = await evaluate(send, 'window.location.href');
  if (SECURITY_PATH.test(String(href || ''))) {
    console.error(`命中安全校验，请人工接管（${stage}：${href}）`);
    return false;
  }
  return true;
}

async function navigate(send, url, minLen, timeoutMs) {
  // gotoPage 负责真实导航；其正文等待对列表页足够，对详情页随后再按 JD 等一次。
  await gotoPage(send, url, { minLen, timeoutMs });
  return evaluate(send, browserFunction(waitForBodyText, { minLen, timeoutMs }));
}

function parseArgs(argv) {
  const options = { keyword: '', city: '', limit: 10, pages: 1, port: 9222, noFilter: false, require: '', experience: '' };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--city' || arg === '--limit' || arg === '--pages' || arg === '--port' || arg === '--require' || arg === '--experience') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少参数值`);
      options[arg.slice(2)] = value;
      i += 1;
    } else if (arg === '--no-filter') {
      options.noFilter = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`未知参数：${arg}`);
    } else {
      positional.push(arg);
    }
  }
  options.keyword = positional.join(' ').trim();
  options.limit = Number(options.limit);
  options.pages = Number(options.pages);
  options.port = Number(options.port);
  if (!options.help && !options.keyword) throw new Error('请提供搜索关键词，例如：node search.mjs "质量管理" --city 长沙');
  if (!Number.isInteger(options.limit) || options.limit < 1) throw new Error('--limit 必须是正整数');
  if (!Number.isInteger(options.pages) || options.pages < 1) throw new Error('--pages 必须是正整数');
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error('--port 必须是 1-65535 的整数');
  return options;
}

function safeKeyword(keyword) {
  // 允许中英文和数字，其余（含空格、路径分隔符）统一替换为下划线。
  const safe = keyword.replace(/[^A-Za-z0-9\u4e00-\u9fff]/g, '_');
  return safe || '关键词';
}

function printUsage() {
  console.log('用法：node search.mjs "<关键词>" --city 长沙 --limit 10 --pages 1 [--require 质量,品质,QA,QC] [--no-filter] [--port 9222]');
  console.log('city 缺省时遍历 profile.cities（长沙/深圳/广州）；输出目录为 ~/.boss-apply/out/');
  console.log('默认剔除进厂/劳务岗（包吃住、日结、坐班长白班、人力资源/企业管理类公司等）；--require 追加"岗位名必须含"的词；--no-filter 关闭过滤。');
  console.log('--experience 追加求职类型过滤（102=应届生，108=在校生，101=经验不限；可逗号分隔），用于只看校招/实习岗。');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }
  const [cityCodes, profile] = await Promise.all([
    readFile(path.join(ASSETS_DIR, 'city_codes.json'), 'utf8').then(JSON.parse),
    readProfile(),
  ]);
  const cities = options.city ? [options.city] : profile.cities;
  if (!Array.isArray(cities) || !cities.length) throw new Error('profile.cities 为空，且未指定 --city');
  for (const city of cities) {
    if (!cityCodes[city]) throw new Error(`未找到城市代码：${city}`);
  }

  // 自动拉起专用 Edge（~/.boss-apply/edge-profile），靠 cookie 备份恢复登录态。
  await ensureEdge({ port: options.port });
  const { send, close } = await connectCDP(options.port);
  try {
    const login = await checkLogin(send);
    if (!login || !login.loggedIn) {
      console.error('请先在 Edge 里登录 BOSS直聘');
      process.exitCode = 1;
      return;
    }
    console.log(`登录检查通过，开始搜索“${options.keyword}”（城市：${cities.join('、')}）`);
    const filter = buildFilter(profile, options);
    if (filter) {
      console.log(`岗位性质过滤已开启：剔除岗位名含 [${filter.titleBlock.join('/')}] 或公司名含 [${filter.companyBlock.join('/')}] 的岗位${filter.titleRequire.length ? `；岗位名必须含 [${filter.titleRequire.join('/')}]` : ''}`);
    } else {
      console.log('岗位性质过滤已关闭（--no-filter），列表结果将全部进入候选池');
    }

    let stopped = false;
    for (const city of cities) {
      if (stopped) break;
      const seen = new Set();
      const candidates = [];
      let rawCount = 0;
      let cityCount = 0;
      let filteredCount = 0;
      const filteredSamples = [];
      let security = false;

      for (let page = 1; page <= options.pages; page += 1) {
        const url = `https://www.zhipin.com/web/geek/jobs?query=${encodeURIComponent(options.keyword)}&city=${cityCodes[city]}&page=${page}${options.experience ? `&experience=${encodeURIComponent(options.experience)}` : ''}`;
        console.log(`\n[${city}] 打开列表第 ${page}/${options.pages} 页：${url}`);
        await navigate(send, url, 500, 30000);
        // BOSS 列表页是异步渲染：navigate 只保证正文出现，职位卡片可能还没渲染出来。
        // 注意骨架屏阶段可能已有 <a href=/job_detail/> 但文字为空，因此要等到"有链接且链接有文字"。
        let cardReady = 0;
        for (let w = 0; w < 20; w += 1) {
          cardReady = Number(await evaluate(send, `(() => {
            const links = [...document.querySelectorAll('a[href*="/job_detail/"]')];
            return links.filter((l) => (l.textContent || '').trim().length > 1).length;
          })()`)) || 0;
          if (cardReady > 0) break;
          await sleep(500);
        }
        if (!cardReady) console.log(`[${city}] 列表页 10s 内未渲染出职位卡片（可能该关键词真无结果）`);
        if (!(await ensureNotSecurity(send, `${city}列表第${page}页`))) {
          stopped = true;
          security = true;
          break;
        }
        // 抓取结果若为空，可能是页面仍在补渲染，重试最多 3 次再判定真无结果。
        let result = await evaluate(send, browserFunction(scrapeCards, city));
        let items = Array.isArray(result && result.items) ? result.items : [];
        for (let retry = 0; !items.length && retry < 3; retry += 1) {
          await sleep(1500);
          result = await evaluate(send, browserFunction(scrapeCards, city));
          items = Array.isArray(result && result.items) ? result.items : [];
          if (items.length) console.log(`[${city}] 第 ${page} 页重试第 ${retry + 1} 次后抓到 ${items.length} 条`);
        }
        if (!result) throw new Error('列表抓取未返回结果，可能 CDP 已断开');
        if (SECURITY_PATH.test(String(result.href || ''))) {
          console.error('命中安全校验，请人工接管');
          stopped = true;
          security = true;
          break;
        }
        rawCount += items.length;
        console.log(`[${city}] 第 ${page} 页抓到 ${items.length} 条有效卡片（有职位名和 jobId）`);
        for (const item of items) {
          if (!item.jobId || !item.jobName || seen.has(item.jobId)) continue;
          seen.add(item.jobId);
          if (!String(item.location || '').includes(city)) continue;
          // 先过岗位性质过滤：被剔除的不计入 cityCount、不占 --limit 名额。
          const reason = blockedReason(item, filter);
          if (reason) {
            filteredCount += 1;
            if (filteredSamples.length < 8) filteredSamples.push(`${item.jobName}（${reason}）`);
            continue;
          }
          cityCount += 1;
          candidates.push({ ...item, city });
        }
        // 多页之间也留随机间隔，避免快速连续翻页触发风控。
        if (page < options.pages) await sleep(rand(1800, 3000));
      }
      if (security) break;

      // limit 限制进入详情页的岗位数；被 base 过滤的名额不补抓下一页。
      const selected = candidates.slice(0, options.limit);
      if (filteredCount) {
        console.log(`[${city}] 岗位性质过滤剔除 ${filteredCount} 条（进厂/劳务类）${filteredSamples.length ? `，例：${filteredSamples.join('；')}` : ''}`);
      }
      console.log(`[${city}] 列表汇总：抓到 ${rawCount} 条 → 去重且 location 含“${city}” ${cityCount + filteredCount} 条 → 过滤后 ${cityCount} 条 → 本次检查详情 ${selected.length} 条`);
      const confirmed = [];
      for (let i = 0; i < selected.length; i += 1) {
        const job = selected[i];
        const detailUrl = `https://www.zhipin.com/job_detail/${job.jobId}.html`;
        console.log(`[${city}] (${i + 1}/${selected.length}) 检查详情：${job.jobName} / ${job.company || '公司未知'} / ${job.jobId}`);
        await navigate(send, detailUrl, 200, 30000);
        if (!(await ensureNotSecurity(send, `${city} ${job.jobId}详情`))) {
          stopped = true;
          break;
        }
        const detail = await evaluate(send, browserFunction(scrapeDetail, { timeoutMs: 30000 }));
        if (!detail) throw new Error(`详情抓取未返回结果：${job.jobId}`);
        if (detail.security || SECURITY_PATH.test(String(detail.href || ''))) {
          console.error('命中安全校验，请人工接管');
          stopped = true;
          break;
        }
        // base 双重确认：只认详情页「工作地址」是否含目标城市。
        // 不用整页正文判定——正文里的城市名可能是公司总部地址或推荐位，不代表该岗位实际 base。
        // 工作地址缺失/不含城市名 → 剔除，宁缺毋滥。
        const addressHasCity = String(detail.address || '').includes(city);
        if (!addressHasCity) {
          console.log(`[${city}] base 不符/无法确认，剔除：${job.jobName}（工作地址：${detail.address || '未读取到'}）`);
        } else {
          confirmed.push({
            jobId: job.jobId,
            jobName: job.jobName,
            // 合理性校验：详情页 company 与岗位名相同（选择器误命中标题容器）或为空 →
            // 不覆盖列表页已抓到的公司名并打日志；两边都不可信时留空，绝不拿 jobName/地址冒充公司名。
            company: (() => {
              const detailCompany = String(detail.company || '').trim();
              const listCompany = String(job.company || '').trim();
              const jobName = String(job.jobName || '').trim();
              if (detailCompany && detailCompany !== jobName) return detailCompany;
              if (detailCompany === jobName) {
                console.log(`[${city}] 详情页 company 命中岗位标题容器（== jobName），保留列表页公司名：${listCompany || '（空）'}`);
              }
              // 详情无效（==jobName 或为空）都回退列表页，与 salary 守卫对称；列表页同样无效则留空。
              if (listCompany && listCompany !== jobName) return listCompany;
              return '';
            })(),
            // 详情页薪资必须匹配薪资格式且 != jobName 才可用，否则保留列表页值（防 salary == jobName 变体）。
            salaryDesc: (() => {
              const detailSalary = String(detail.salaryDesc || '').trim();
              const listSalary = String(job.salaryDesc || '').trim();
              const jobName = String(job.jobName || '').trim();
              if (detailSalary && detailSalary !== jobName && SALARY_PATTERN.test(detailSalary)) return detailSalary;
              if (detailSalary) {
                console.log(`[${city}] 详情页 salaryDesc 未通过校验（${detailSalary}），保留列表页薪资：${listSalary || '（空）'}`);
              }
              return listSalary;
            })(),
            city,
            location: job.location,
            address: detail.address || '',
            experienceName: detail.experienceName || '',
            degreeName: detail.degreeName || '',
            jd: String(detail.jd || '').slice(0, 3000),
          });
          console.log(`[${city}] base 确认：${job.jobName}（工作地址含“${city}”）`);
        }
        // 详情请求之间固定随机间隔；安全校验或最后一个岗位后无需再等待。
        if (i < selected.length - 1) await sleep(rand(1800, 3000));
      }

      console.log(`[${city}] 统计：抓了多少 ${rawCount} → 在目标城市多少 ${cityCount} → base 确认后多少 ${confirmed.length}`);
      if (stopped) {
        // 安全校验中止：绝不写输出文件，也不覆盖已有正常结果，避免残缺结果被当成完整批次消费。
        console.log(`[${city}] 因安全校验中止，本次未写输出文件；已确认 ${confirmed.length} 条，请人工接管后重跑。`);
      } else {
        await mkdir(OUT_DIR, { recursive: true });
        const outPath = path.join(OUT_DIR, `${city}-${safeKeyword(options.keyword)}${options.experience ? '-校招' : ''}.json`);
        await writeFile(outPath, `${JSON.stringify(confirmed, null, 2)}\n`, 'utf8');
        console.log(`[${city}] 输出路径：${outPath}`);
      }
      if (stopped) break;
      if (city !== cities[cities.length - 1]) await sleep(rand(1800, 3000));
    }
    if (stopped) process.exitCode = 2;
  } finally {
    // 只关闭 CDP 连接，不关闭用户的 Edge 窗口。
    await close();
  }
}

main().catch((error) => {
  console.error(`搜索失败：${error && error.stack ? error.stack : error}`);
  process.exitCode = 1;
});
