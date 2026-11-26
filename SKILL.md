---
name: boss-apply
description: 在 BOSS直聘 上自动求职投递——按长沙/深圳/广州搜索岗位、base 地点双重确认、自动打招呼、按 JD 和候选人真实经历生成简短自我介绍、对方回复后自动发送附件简历。用 CDP 驱动本机 Edge，零第三方依赖。当用户说"帮我投BOSS""投简历""跑今天的投递""看有没有人回复我"时使用。需要登录态，命中安全校验立即人工接管。
---

# BOSS直聘 自动投递（长沙 / 深圳 / 广州）

驱动本机 Edge 完成求职闭环：**搜岗 → 确认 base → 打招呼 → 发自我介绍 → 对方回复后发简历**。

> 候选人画像在 `~/.boss-apply/profile.json`（含教育背景/实习 highlights/技能证书），换城市/岗位/简历直接改这个文件。

## 反爬红线（违反会被风控/清空页面）
- 只用 Page / Runtime / Input / DOM 四个 CDP 域；**禁止** Debugger、isolated worlds、MCP browser 桥。
- 点击必须真实坐标 `Input.dispatchMouseEvent`；发送按钮 `el.click()` 不触发。
- contenteditable 输入用 `Input.insertText`；发送用 Enter。
- **串行**，每岗间隔 8–14s，单批 ≤ 20 个，**不并发、不连投、不刷量**。
- 命中 `/security-check`、滑块、账号异常 → **立即停止，交用户人工接管**。

## 首次准备（只做一次）
1. **登录态**：BOSS直聘必须在带调试端口的 Edge 里登录过。若日常 Edge 已在运行，需先完全退出再用原 profile 启动：
   ```powershell
   Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force
   & "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" `
     --remote-debugging-port=9222 `
     --user-data-dir="$env:LOCALAPPDATA\Microsoft\Edge\User Data"
   ```
   > 这会关掉用户开着的 Edge，**事先告知用户**。或用独立 profile 登录一次 BOSS。
2. **画像落盘**：把 `assets/profile.json` 复制到 `~/.boss-apply/profile.json`，确认 `resumePath` 指向真实简历 PDF。
   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\.boss-apply" | Out-Null
   Copy-Item "<skill>\assets\profile.json" "$env:USERPROFILE\.boss-apply\profile.json" -Force
   ```

## 使用流程

### 第 1 步：搜索 + base 双重确认
```
node scripts/search.mjs "质量管理" --city 长沙 --limit 10 --pages 1
node scripts/search.mjs "供应链"  --city 深圳 --limit 10
node scripts/search.mjs "供应链"  --city 广州 --limit 10
```
- 搜索限定城市 → 详情页 `.location-address` 二次确认，**base 不在三城直接剔除**。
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
| `scripts/cdp.mjs` | CDP 底座：连接/拟人点击/insertText/附件上传/登录预检/安全校验 |
| `scripts/search.mjs` | 三城搜索 + base 双重确认 + 详情提取 |
| `scripts/apply.mjs` | 打招呼 + 按 JD 生成自我介绍 + 发送验证 + 台账 |
| `scripts/reply.mjs` | 回复监测 + 发附件简历 |
| `assets/profile.example.json` | 画像模板（真实画像在 `~/.boss-apply/profile.json`，含教育/实习 highlights/技能证书/简历路径/节奏，不上传） |
| `assets/city_codes.json` | 城市代码（长沙101250100/深圳101280600/广州101280100） |
| `~/.boss-apply/` | 个人数据：profile.json、ledger.json、out/ |

## 给 agent 的协作规则
- **不要编造经历**：自我介绍只能用 profile.highlights 里的真实经历；JD 不相关就用通用介绍，不硬凑。
- **首次发送前**：明确告诉用户"点立即沟通会自动发一条 BOSS 默认招呼，撤不回"，并让用户看过第 1 步的岗位清单。
- **选择器失效**：BOSS 改版频繁，优先按文本内容定位，类名不可靠；把新情况追加到 `references/pitfalls.md`。
- **不可逆操作**：发消息、发简历前若用户没明确授权批量，先小批量（--limit 2）验证。

## 已知坑
见 `references/pitfalls.md`（猎头挂单、btn-send 需真实点击、发送验证不能查 body.innerText、自动默认招呼语等）。
