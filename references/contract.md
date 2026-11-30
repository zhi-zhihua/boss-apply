# boss-apply 接口契约（所有脚本必须遵守，不得偏离）

## 技术硬约束
- 运行环境：Windows + 本机 Microsoft Edge，通过 CDP 控制，端口默认 9222。
- Node ≥ 22（本机 v24），只用内置 `fetch` / `WebSocket` / `node:fs` / `node:path`，**零第三方依赖**。
- **只用 Page / Runtime / Input / DOM / Network 域。禁止启用 Debugger、禁止 isolated worlds、禁止任何 MCP browser 桥**——BOSS 反爬会识别这些并清空页面。
- 所有 DOM 读取用 `Runtime.evaluate`（returnByValue:true）。**点击方式按控件分裂，不存在统一规则**：普通链接/`a[redirect-url]` 用 JS `el.click()`；旧版 `.btn-send` 用 `Input.dispatchMouseEvent` 真实坐标（js click 不触发）；新版 `.send-message` 与弹窗 `.btn.btn-sure`（「继续沟通」）用 JS `el.click()`（坐标无效）。改动前必须单岗实测，完整矩阵见 `references/pitfalls.md`。contenteditable 输入用 `Input.insertText`；Enter 仅作发送兜底（`Input.dispatchKeyEvent`）。

## 数据目录（个人数据与代码分离）
- 代码：`<skill>/scripts/*.mjs`
- 数据：`~/.boss-apply/`（即 `join(os.homedir(), '.boss-apply')`）
  - `profile.json` 候选人画像
  - `ledger.json` 总台账 `{ applied: { jobId: {jobName,company,city,salary,at,stage} }, ... }`
  - `out/<city>-<keyword>.json` 搜索+详情结果（search.mjs 产出，apply.mjs 消费）
  - `runs/` 每批次日志

## cdp.mjs 导出（其他脚本 `import { ... } from './cdp.mjs'`）
```js
connectCDP(port=9222) -> { send, close }     // send(method, params) -> Promise<result>
evaluate(send, expression) -> any            // Runtime.evaluate 封装，返回 value
gotoPage(send, url, {minLen=400, timeoutMs=30000}) -> {url,len}  // 导航并等正文
clickAt(send, x, y)                          // 拟人真实坐标点击
insertText(send, text)                       // 分段 Input.insertText 输入（拟人节奏）
pressEnter(send)                             // Enter 发送
uploadFiles(send, selector, absPaths)        // DOM.setFileInputFiles 上传附件（需要 DOM.enable）
checkLogin(send) -> {loggedIn:bool, url}     // 登录预检；未登录返回 false
sleep(ms), rand(a,b)                         // 工具
```

## profile.json 结构
```json
{
  "name": "张三",
  "intro": "一句话自我定位",
  "targetRoles": ["质量管理","质量工程师","QA","QC","供应链","供应链管理","采购","物流","关务","生产管理","管培生"],
  "cities": ["长沙","深圳","广州"],
  "resumePath": "简历 PDF 绝对路径",
  "highlights": [ { "keys": ["匹配JD的关键词"], "text": "对应经历的一句话卖点" } ],
  "education": "XX大学 XX专业 本科 2027届",
  "skills": ["Excel数据透视表","Python(pandas)","数据统计分析","CAD制图","ISO9000/GSP/化妆品法规(自学)"],
  "certs": ["CET-6","普通话二级甲等","计算机二级(Python)","WPS二级"],
  "greetingMaxLen": 200,
  "pacing": { "gapMs": [8000,14000], "maxPerRun": 20 }
}
```

## 各脚本职责
- `search.mjs "<关键词>" --city 长沙 --limit N --pages M` → 写 `out/<city>-<kw>.json`，元素含 `{jobId,jobName,company,salaryDesc,city,location,address,experienceName,degreeName,jd}`。只保留 base 在目标城市的岗位（详情页 address 双重确认）。
- `apply.mjs --input <out.json> [--limit N] [--start N] [--dry]` → 对每个岗位：开详情页→点「立即沟通」→处理「沟通新职位」弹窗→生成打招呼+自我介绍→insertText 输入→Enter 发送→验证→写台账。自我介绍由 SKILL.md 里的 prompt 让 agent 生成后写入 json 的 `greeting` 字段，或脚本内置模板。
- `reply.mjs [--once] [--interval S]` → 轮询消息页，找已读/有回复的会话→检测到 HR 新回复→发附件简历（profile.resumePath）。
