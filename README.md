# boss-apply · BOSS直聘自动投递 Skill

> 驱动本机 Edge，按城市搜索岗位 → base 地点双重确认 → 自动打招呼 → **按 JD 逐岗生成定制自我介绍** → 对方回复后自动发送附件简历。
> 零第三方依赖，只用 Node 内置模块 + CDP（Chrome DevTools Protocol）。

## 它能做什么

| 能力 | 说明 |
|---|---|
| 🔍 按城市搜岗 | 默认长沙 / 深圳 / 广州，可改；按关键词搜索并翻页 |
| 📍 base 地点双重确认 | 搜索限定城市 + 详情页「工作地址」二次核对，不在目标城市直接剔除 |
| 👋 自动打招呼 | 点「立即沟通」，发一条简短招呼 |
| ✍️ 按 JD 定制自我介绍 | **每个岗位的自我介绍都不同**——agent 读 JD 后从你的真实经历里挑最贴合的点写，不是固定模板拼接 |
| 📎 回复后发简历 | 监测到 HR 回复后，自动把简历 PDF 作为附件发过去 |
| 🛡️ 反爬保护 | 只用安全 CDP 域、按控件选择正确点击方式、串行节奏、命中安全校验立即人工接管 |
| 📒 投递台账 | 已投/已发简历去重，跨批次不重复 |

## 工作原理

不依赖 Playwright / Puppeteer / 任何 npm 包，也不走 MCP browser 桥（会被 BOSS 反爬识别并清空页面）。
直接对本机已运行的 Edge 用 CDP，且**只用 Page / Runtime / Input / DOM 四个域**：

- 点击：**按控件分裂**——普通链接用 JS `el.click()`；旧版 `.btn-send` 用 `Input.dispatchMouseEvent` 真实坐标；新版 `.send-message` 与弹窗 `.btn.btn-sure` 用 JS `el.click()`。完整矩阵见 `references/pitfalls.md`
- 输入：`Input.insertText`（contenteditable 下 `dispatchKeyEvent{char}` 无效）
- 发送：Enter；换行 Ctrl+Enter
- 附件：`DOM.setFileInputFiles` 直接设置文件路径，无需系统对话框

## 目录结构

```
boss-apply/
├── SKILL.md                 # 给 agent 的编排文档（反爬红线 + 使用流程）
├── README.md                # 本文件
├── scripts/
│   ├── cdp.mjs              # CDP 底座：连接 / 拟人点击 / insertText / 附件上传 / 登录预检 / 安全校验
│   ├── search.mjs           # 三城搜索 + base 双重确认 + 详情提取
│   ├── apply.mjs            # 打招呼 + 发自我介绍 + 发送验证 + 台账
│   └── reply.mjs            # 回复监测 + 发附件简历
├── assets/
│   ├── profile.example.json # 画像模板（真实 profile 含隐私，不上传）
│   └── city_codes.json      # 城市代码（长沙101250100/深圳101280600/广州101280100）
└── references/
    ├── contract.md          # 脚本间接口契约
    └── pitfalls.md          # 实战踩坑记录
```

个人数据与代码分离，存放在 `~/.boss-apply/`（`profile.json`、`ledger.json`、`out/`），升级 skill 不会被抹掉。

## 环境要求

- Windows + 本机 Microsoft Edge
- Node ≥ 22（用内置 `fetch` / `WebSocket`）
- BOSS直聘账号在带调试端口的 Edge 里登录过

## 首次准备（只做一次）

### 1. 登录态固定（之后永久免登录）

本 skill 使用**专用浏览器 profile** `~/.boss-apply/edge-profile`，与日常 Edge 完全隔离，互不干扰。
登录成功后 cookie 会自动备份到 `~/.boss-apply/cookies.json`，每次运行前自动回填。

首次跑一次登录助手，**扫码一次即可，之后都不用再登录**：

```powershell
node scripts/login.mjs            # 启动专用浏览器并等待扫码，成功后自动备份登录态
node scripts/login.mjs --status   # 查看当前登录态与 cookie 备份信息
node scripts/login.mjs --timeout 300
```

日常投递**不需要手动启动浏览器**：`search.mjs` / `apply.mjs` / `reply.mjs` 会自动拉起专用 Edge
并回填 cookie，正常情况下你什么都不用做。

> ⚠️ BOSS 平台可能强制会话失效（安全策略），届时重跑 `node scripts/login.mjs` 补登一次即可。
> 这是平台行为，任何本地手段都无法绕过。

**从已有登录态迁移**（不想再扫码）：先用带调试端口的 Edge 打开你已登录的日常 profile，
跑一次脚本让它备份 cookie，再切到专用 profile 即可（本 skill 的 `checkLogin` 会自动完成备份与回填）。

### 2. 建画像

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.boss-apply\out" | Out-Null
Copy-Item assets/profile.example.json "$env:USERPROFILE\.boss-apply\profile.json"
```

编辑 `~/.boss-apply/profile.json`：填你的姓名、教育背景、实习经历 highlights、技能证书、`resumePath`（简历 PDF 绝对路径）、目标城市。

## 使用流程

### 第 1 步：搜索 + base 确认（只读，不发消息）

```powershell
node scripts/search.mjs "质量实习生" --city 长沙 --limit 6 --pages 1
node scripts/search.mjs "供应链"   --city 深圳 --limit 10
# 不带 --city 则遍历 profile.cities 全部城市
```

产出 `~/.boss-apply/out/<城市>-<关键词>.json`，含岗位/公司/薪资/工作地址/JD。**先把结果给用户看，确认投哪些。**

### 第 1.5 步：按 JD 逐岗写自我介绍（关键）

agent 逐岗读 `jd` 字段，从 profile 的真实经历里挑最贴合该岗位的点，写一段 ≤200 字的定制自我介绍，填进该岗的 `introduction` 字段。

> 质控岗突出实验室质控、供应链岗突出采购/标书、供应商岗突出文审+base+能出差——**每岗不同**。只用真实经历，不编造。

### 第 2 步：打招呼 + 发自我介绍

```powershell
node scripts/apply.mjs --input ~/.boss-apply/out/长沙-质量实习生.json --limit 6
# --dry 先演练不真实发；--start N 断点续跑
# --allow-contacted 对「详情页显示继续沟通」的岗位补发定制文案（默认跳过，防重复打招呼）
```

> ⚠️ 点「立即沟通」会先自动发一条 BOSS 默认招呼（**撤不回**），再发定制自我介绍。首次前告知用户。

**公司级去重与 uncertain 台账**：默认启用公司级去重（`dedupeByCompany: true`），同一公司已有任意投递记录时跳过新岗位，记为 `skipped-company`；设为 `false` 可允许同公司不同岗位重复投递。`uncertain`（发送结果不确定）的岗位也会写入台账，stage 为 `uncertain`，默认下批跳过（记 `skipped-uncertain`），避免实际已发出却重复发送。确认没发出的，用 `node scripts/ledger.mjs delete <jobId> --yes` 删除后即可重投；也可加 `--retry-uncertain` 或在 profile 设 `retryUncertain: true` 允许重试（发送证据待核验的 `pending` 记录任何开关都不能绕过）。

## SQLite 台账（boss.db）

**投递、回复、CLI 共用同一 SQLite 主台账** `~/.boss-apply/boss.db`（Node ≥22 内置 `node:sqlite`，零依赖）；
`ledger.json` 只是每次写库后自动生成的**只读快照**，供人工查看，不要手改它——改了也会被下次快照覆盖。

- 首次运行任意脚本时，若目录里存在旧 `ledger.json` 而数据库为空，会**先字节级备份**（`ledger.json.backup-*.json`）再自动迁移；
  数据库一旦初始化，旧 JSON 的增删不会再影响台账。
- 独立增删查改用 CLI：

```powershell
node scripts/ledger.mjs list                          # 全部投递（支持 --stage/--company/--city/--keyword/--limit）
node scripts/ledger.mjs show <jobId>                  # 单条完整详情 + events 轨迹 + HR 回复
node scripts/ledger.mjs add <jobId> --jobName X --company X --city X [--stage X]
node scripts/ledger.mjs update <jobId> --stage replied --note X
node scripts/ledger.mjs delete <jobId> --yes          # 软删除，保留轨迹与简历发送证据
node scripts/ledger.mjs stats                         # 总数/阶段/城市/公司分布
node scripts/ledger.mjs export                        # 手动刷新 ledger.json 快照
node scripts/ledger.mjs reply <jobId> --hr X --content X   # 记录 HR 回复，stage 转 replied
```

- 测试或多库场景用 `--db <路径>`（或环境变量 `BOSS_APPLY_DATA_DIR`）完全隔离，不会碰默认目录。
- 发送成功但写库失败时，`out/pending-ledger.jsonl` 会留一条"待人工核实"证据并停止本批，绝不自动重发。


### 第 3 步：回复监测 + 发附件简历

```powershell
node scripts/reply.mjs --once            # 跑一轮
node scripts/reply.mjs --interval 60     # 每 60s 轮询
```

检测 HR 回复 → `DOM.setFileInputFiles` 发简历 → 验证右侧出现附件才标 `resume_sent`（不误标、可重试）。
简历去重看**累计历史证据**（resumeAt/发送事件/回复已处理），后续阶段推进或 HR 再回复都不会导致重发同一份简历。

## 安全边界（务必遵守）

- **串行**，每岗间隔 8–14s，单批 ≤ 20 个，**不并发、不连投、不刷量**
- 命中 `/security-check`、滑块、账号异常 → **立即停止，人工接管**，绝不自动绕过
- 不可逆操作（发消息、发简历）前先小批量验证；首次投递前明确告知用户默认招呼语不可撤回
- 自动投递有**账号风控/封号风险**，请克制使用，遵守 BOSS直聘用户协议

## 给 agent 的协作规则

- **不编造经历**：自我介绍只用 profile 里的真实经历，JD 不相关就走通用介绍
- **选择器失效**：BOSS 改版频繁，优先按文本定位，类名不可靠；新情况追加到 `references/pitfalls.md`

## 许可与免责

仅供学习交流与个人求职辅助。使用产生的账号风险由使用者自行承担。
