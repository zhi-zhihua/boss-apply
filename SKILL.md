---
name: boss-apply
description: 在 BOSS直聘 上自动求职投递——按 profile.cities 配置的多城市（当前长沙/深圳/广州/北京/上海/武汉/杭州，可增删）搜索岗位、岗位性质过滤（剔除进厂/劳务岗）、base 地点双重确认、自动打招呼、按 JD 和候选人真实经历生成简短自我介绍、对方回复后自动发送附件简历。用 CDP 驱动本机 Edge，零第三方依赖。当用户说"帮我投BOSS""投简历""跑今天的投递""看有没有人回复我"时使用。需要登录态，命中安全校验立即人工接管。
---

# BOSS直聘 自动投递（多城市，按 profile.cities 配置）

驱动本机 Edge 完成求职闭环：**搜岗（含岗位性质过滤）→ 确认 base → 打招呼 → 发自我介绍 → 对方回复后发简历**。

> 候选人画像在 `~/.boss-apply/profile.json`（含教育背景/实习 highlights/技能证书/目标城市/过滤规则），换城市/岗位/简历直接改这个文件。城市码见 `assets/city_codes.json`（含全国主要城市）。

## 反爬红线（违反会被风控/清空页面）
- 只用 Page / Runtime / Input / DOM 四个 CDP 域；**禁止** Debugger、isolated worlds、MCP browser 桥。
- **点击方式按控件分裂，不要套用统一规则**：普通链接/`a[redirect-url]` 用 JS `el.click()`；旧版 `.btn-send` 用真实坐标 `Input.dispatchMouseEvent`；新版 `.send-message`、弹窗 `.btn.btn-sure`（「继续沟通」）用 JS `el.click()`。改点击方式前先单岗实测，完整矩阵见 `references/pitfalls.md`。
- contenteditable 输入用 `Input.insertText`；发送优先点发送按钮，Enter 仅作兜底（BOSS 新版 Enter 不发送）。
- **串行**，每岗间隔 8–14s，单批 ≤ 20 个，**不并发、不连投、不刷量**。
- 命中 `/security-check`、滑块、账号异常 → **立即停止，交用户人工接管**。

## 首次准备（只做一次）

### 1. 登录态固定（之后永久免登录）
本 skill 使用**专用浏览器 profile** `~/.boss-apply/edge-profile`，与日常 Edge 完全隔离；
登录成功后 cookie 自动备份到 `~/.boss-apply/cookies.json`，每次运行前自动回填。

首次只需跑一次登录助手（扫码一次即可，之后都不用再登录）：
```powershell
node scripts/login.mjs            # 启动专用浏览器并等待扫码，成功后自动备份登录态
node scripts/login.mjs --status   # 随时查看登录态与备份信息
node scripts/login.mjs --timeout 300
```

**日常投递无需手动启动浏览器**：`search.mjs` / `apply.mjs` / `reply.mjs` 会自动拉起专用 Edge
并回填 cookie，正常情况下你什么都不用做。

> ⚠️ BOSS 平台可能强制会话失效（安全策略），届时重跑 `node scripts/login.mjs` 补登一次即可。
> 这属于平台行为，任何本地手段都无法绕过。

### 2. 画像落盘
把 `assets/profile.json` 复制到 `~/.boss-apply/profile.json`，确认 `resumePath` 指向真实简历 PDF。
```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.boss-apply" | Out-Null
Copy-Item "<skill>\assets\profile.json" "$env:USERPROFILE\.boss-apply\profile.json" -Force
```

## 使用流程

### 第 1 步：搜索 + 岗位性质过滤 + base 双重确认
```
node scripts/search.mjs "质量管理" --city 长沙 --limit 10 --pages 1
node scripts/search.mjs "质量管理" --city 长沙 --limit 10 --experience 102,108   # 只看校招（应届生102 + 在校生108）
node scripts/search.mjs "校招"     --city 深圳 --limit 15 --experience 102,108   # 用「校招/2027届/应届」当关键词，命中校招岗最多
node scripts/search.mjs "供应链"  --city 广州 --limit 10
```
- **校招过滤（`--experience`，2026-12-20 加）**：`--experience 102,108` 在 URL 上带 `experience=102,108`（102=应届生、108=在校生、101=经验不限），BOSS 侧过滤，**用户明确要求只投校招/应届岗时必用**；输出文件名会带 `-校招` 后缀，不覆盖普通搜索结果。
  - 注意：校招岗详情页的 `experienceName` 可能为空或被抓成公司成立年份（如 `1993年`）——**不能靠它判断是否校招**，以搜索 URL 的 `experience` 参数为准。
  - 关键词「校招」「2027届」「应届」配合 `--experience` 命中校招岗最多；普通关键词（质量/供应链/采购）在 `--experience` 下结果偏少。
  - 仍要按用户意向做方向过滤：零售/门店/餐饮管培（山姆、朴朴、肯德基、便利店、ZARA）、运营/销售/市场管培、猎头、软件测试/软件 QA、医学检验、质检员/检验员/品检员/品控员/巡检等进厂检验岗，都要在选岗脚本里剔掉（`KEEP`/`DROP` 规则）。
- **岗位性质过滤（默认开启，2026-12-02 加）**：在候选池阶段剔除**进厂/劳务类**岗位——岗位名含「包吃住/当天安排/不体检/日结/元时/坐班/长白班/急招/直招/小时工/普工/包装工/操作工/临时工/计件/爆单/满18/可带手机/`/h`」或公司名含「人力资源/企业管理/人才/劳务/人力/外包」的，一律不进候选池、不占 `--limit` 名额。**这是硬需求**：蓝领关键词的搜索结果是噪声主导的，不过滤就会把工厂普工岗投出去。另外 `profile.excludeTitles`（如 `["质检员"]`，2026-12-03 用户决定：质检员岗全是进厂岗）会整词排除指定岗位名，剔除时日志显示「用户排除岗位"xx"」。
- `--require 质量,品质,QA,QC,检验` 可追加"岗位名必须含"的正向锚点（蓝领类关键词强烈建议加）；`--no-filter` 整体关闭。
- 过滤后脚本会打印剔除条数与样例，**核对是否误伤正规岗**（"包住/提供宿舍"是正规药企福利，未列入黑名单）。
- 搜索限定城市 → 详情页 `.location-address` 二次确认，**base 不在目标城市直接剔除**。
- 产出 `~/.boss-apply/out/<city>-<关键词>.json`，含 jobId/公司/薪资/base/JD。
- **先把结果读给用户看**（岗位、公司、薪资、base），让用户确认投哪些。

### 第 1.5 步：按 JD 逐岗写自我介绍（关键，别跳过）
**不要让脚本千篇一律地拼接自我介绍。** search 产出 JSON 后，agent（大脑）必须**逐岗读 `jd` 字段**，从 `profile.json` 的真实经历里挑最贴合该岗位 JD 的点，写一段 ≤200 字的定制自我介绍，填进该岗的 `introduction` 字段：
- 每个岗位突出的经历**应当不同**（质控岗突出实验室质控，供应链岗突出标书/采购，供应商岗突出文审+base+能出差）。
- **只用 profile 里真实存在的经历**，不编造；JD 要求的硬条件（专业/base/出差/经验）若候选人符合就在文案里点明。
- 写完后把 JSON 交给第 2 步；`apply.mjs` 优先用 `introduction`，没填才退回关键词拼接兜底。

### 第 2 步：打招呼 + 发自我介绍
```
node scripts/apply.mjs --input ~/.boss-apply/out/长沙-质量管理.json --limit 10
```
- 点「立即沟通」（BOSS 会自动发一条默认招呼，撤不回——**首次前告知用户**）→ 发一条合成消息：
  - 第 1 段 打招呼：简短一句表达兴趣。
  - 第 2 段 自我介绍：按 JD 关键词从 `profile.highlights` 匹配最相关经历（≤2 条）+ 教育背景 + 技能证书，≤200 字。
- 已沟通过的、已下架的跳过；写入台账去重。
- 详情页显示「继续沟通」但台账无记录时，默认判为 `skipped-contacted` 跳过（防止台账缺失导致重复打招呼）；
  若确知只是默认招呼已发、定制文案未发出，加 `--allow-contacted` 补发。
- `--dry` 先演练不真实发。

### 第 3 步：回复监测 + 发附件简历
```
node scripts/reply.mjs --once          # 跑一轮看有没有人回
node scripts/reply.mjs --interval 60   # 每 60s 轮询
```
- 找有未读/新回复的会话 → 确认最新一条是 HR 发的 → 用 `DOM.setFileInputFiles` 把 `profile.resumePath` 的简历 PDF 发过去 → 补一句"这是我的简历，请您查收~"。
- 台账标 `resume_sent`，同一会话不重复发。

## 文件结构
| 路径 | 作用 |
|---|---|
| `scripts/session.mjs` | **登录态持久化**：专用 profile 管理 / 自动拉起 Edge / cookie 备份与回填 |
| `scripts/login.mjs` | **一次性登录助手**：扫码一次后永久免登录，`--status` 查看状态 |
| `scripts/cdp.mjs` | CDP 底座：连接/拟人点击/insertText/附件上传/登录预检（含自动恢复+备份 cookie）/安全校验 |
| `scripts/search.mjs` | 三城搜索 + base 双重确认 + 详情提取 |
| `scripts/apply.mjs` | 打招呼 + 按 JD 生成自我介绍 + 发送验证 + 台账 |
| `scripts/reply.mjs` | 回复监测 + 发附件简历 |
| `assets/profile.example.json` | 画像模板（真实画像在 `~/.boss-apply/profile.json`，含教育/实习 highlights/技能证书/简历路径/节奏，不上传） |
| `assets/city_codes.json` | 城市代码（长沙101250100/深圳101280600/广州101280100） |
| `~/.boss-apply/` | 个人数据：profile.json、ledger.json、cookies.json、out/、edge-profile/（专用浏览器配置，勿删） |

## 给 agent 的协作规则
- **不要编造经历**：自我介绍只能用 profile.highlights 里的真实经历；JD 不相关就用通用介绍，不硬凑。
- **首次发送前**：明确告诉用户"点立即沟通会自动发一条 BOSS 默认招呼，撤不回"，并让用户看过第 1 步的岗位清单。
- **选择器失效**：BOSS 改版频繁，优先按文本内容定位，类名不可靠；把新情况追加到 `references/pitfalls.md`。
- **不可逆操作**：发消息、发简历前若用户没明确授权批量，先小批量（--limit 2）验证。

## 已知坑
见 `references/pitfalls.md`（猎头挂单、btn-send 需真实点击、发送验证不能查 body.innerText、自动默认招呼语等）。
