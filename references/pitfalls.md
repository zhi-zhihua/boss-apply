# 已知坑（来自同类 BOSS 自动投递项目的实战记录 + 本项目设计约束）

## 反爬 / 风控
- **只用 Page/Runtime/Input/DOM 四个 CDP 域**。启用 Debugger、isolated worlds、Runtime.enable，或用 chrome-devtools-mcp 桥，会被 BOSS 反爬识别并把页面清空成 about:blank。实测：手写最小 CDP 客户端 12/12 探活成功，MCP 桥 3 秒内清空页面。
- **命中 `/security-check`、`/verify-slider`、滑块、账号异常 → 立即停止，人工接管**，不要尝试自动绕过。

## 点击 / 输入
- **点击方式按控件分裂，不存在"统一用坐标"或"统一用 JS click"**（踩过两次反向坑）：
  | 控件 | 有效方式 | 证据 |
  |---|---|---|
  | 普通链接 / `a[redirect-url]`（立即沟通入口） | JS `el.click()` | 坐标常点偏 |
  | **旧版 `.btn-send`**（发送） | 真实坐标 `Input.dispatchMouseEvent` | JS `el.click()` 不触发 |
  | **新版 `.send-message`**（弹窗发送） | JS `el.click()` | 坐标无效 |
  | **`.btn.btn-sure`**（「已向BOSS发送消息」弹窗的「继续沟通」） | JS `el.click()` | 2026-11 实测：坐标点击后弹窗不消失→15s 超时→error；JS click 约 3s 进入聊天页 |
  > 改点击方式前必须先单岗实测确认生效（`--dry` 只验证选岗与文案，**不点击不发送**，无法验证点击），不要凭文档推断。
- **弹窗按钮不能用 `querySelector('.btn.btn-sure')` 取第一个**：会命中背景页控件。必须遍历候选，按「文本匹配 + 可见 + 在弹窗容器内」三重筛选。
- **JS 点击后页面会跳转，此时 `Runtime.evaluate` 会抛 `Execution context was destroyed`**：这是正常中间态，必须捕获并继续轮询，否则会把成功跳转误记成 error（详见 `apply.mjs` `isNavigationError`）。
- **contenteditable 聊天框用 `Input.insertText`**；`dispatchKeyEvent{type:'char'}` 对 contenteditable 无效。
- 换行用 **Ctrl+Enter**（BOSS 的换行快捷键）；发送优先点发送按钮，Enter 仅作兜底（新版 Enter 不发送）。

## 打招呼 / 发送验证
- **点「立即沟通」时 BOSS 会自动发一条平台默认招呼语，撤不回**，自定义文案会作为第二条到达。若用户只想发一条，去 BOSS 设置里关掉"自动打招呼语"。**首次投递前必须告知用户这一点。**
- **发送验证不能查 `body.innerText`**——左侧会话列表的预览会污染结果。只查聊天输入框的 `innerText.length`（发送后应清空）。
- 读消息面板时过滤 **x>320** 的区域，避免左侧会话列表污染。

## 会话定位
- **猎头挂单**：点沟通后会话可能挂在猎头公司名下而非原公司名，按原公司名找会话会失败。默认建议过滤猎头岗。
- 会话定位 key 用聊天页实际显示的中文公司名/岗位名子串，不要用自造拉丁 key。
- **BOSS 改版频繁**：类名不可靠，选择器失效时优先按文本内容定位。所有脚本都做了类名+文本双兜底。

## base 地点
- 搜索城市限定只是第一层；**必须读详情页 `.location-address` 二次确认**，防止"总部在三城但岗位 base 在异地"或城市代码漂移导致错投。

## 详情页字段污染（company/salary 被岗位名覆盖）
- **症状**：search.mjs 输出 `company == jobName`（如 `采购助理 | 采购助理`），偶发 `salary == jobName` 变体；company 还可能被地址或"查看全部"等 UI 按钮文本冒充。
- **根因**：BOSS 详情页岗位标题容器（`.job-banner .info-primary .name`）与公司名容器共用泛化的 `.name`/`[class*="salary"]` 类名体系；详情页选择器盲取"第一个非空"文本会命中标题容器。详情页版式还与列表页不同——列表页好用的 `.company-info .name` 在详情页不保证存在。
- **正确做法**：
  1. 详情页公司名**只信带 `/gongsi/` 链接的 `<a>`**（`a[href*="/gongsi/"]`，含 ka 属性优先），按特异性逐一候选、逐节点校验取第一个非空；
  2. 纯类名兜底文本必须通过合理性校验：**≠ 岗位标题、不匹配薪资格式、不以"工作地址/地址"开头、不在 UI 噪声黑名单**（查看全部/更多/展开…），且以"公司/集团/科技/有限"等词结尾或为纯 ASCII 品牌名；任何一项不过 → 当作没抓到（宁缺勿错）；
  3. **Node 侧二次防线**：详情 company == jobName 或为空 → 不覆盖列表页已抓到的 company 并打一行日志说明；两边都没有 → company 留空字符串，绝不拿 jobName 或地址冒充（地址不是公司名）；
  4. salary 同理：详情值必须匹配薪资格式且 ≠ jobName 才覆盖列表页值，否则保留列表页值并打日志；详情页文本行兜底只截取匹配薪资格式的**片段**（`line.match(pattern)[0]`），不整行照搬。
- **教训**：`const` 提升有 TDZ——在浏览器端函数里引用后面才声明的常量会直接 ReferenceError，新增校验函数时把声明放在使用之前。

## 数据
- 个人数据（profile/ledger/out）放 `~/.boss-apply/`，与代码目录分离，避免升级 skill 时抹掉。
- 台账写盘用 tmp+rename，防半截 JSON。

## 2026-11 本轮确认
- BOSS 弹窗聊天使用 `textarea.input-area` / `.send-message`；聊天页 contenteditable 需触发 `input` 事件激活发送按钮，再点 `.btn-send`。
- 公司名 trim 后为空白时不参与公司去重。
- out 旧批次已备份并清理；今后每次新搜索、新投递，不复用旧清单。
