# 已知坑（来自同类 BOSS 自动投递项目的实战记录 + 本项目设计约束）

## 反爬 / 风控
- **只用 Page/Runtime/Input/DOM 四个 CDP 域**。启用 Debugger、isolated worlds、Runtime.enable，或用 chrome-devtools-mcp 桥，会被 BOSS 反爬识别并把页面清空成 about:blank。实测：手写最小 CDP 客户端 12/12 探活成功，MCP 桥 3 秒内清空页面。
- **命中 `/security-check`、`/verify-slider`、滑块、账号异常 → 立即停止，人工接管**，不要尝试自动绕过。

## 点击 / 输入
- **btn-send（发送按钮）用 js `el.click()` 不触发**，必须真实坐标 `Input.dispatchMouseEvent`。
- **contenteditable 聊天框用 `Input.insertText`**；`dispatchKeyEvent{type:'char'}` 对 contenteditable 无效。
- 换行用 **Ctrl+Enter**（BOSS 的换行快捷键），发送用 Enter。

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

## 数据
- 个人数据（profile/ledger/out）放 `~/.boss-apply/`，与代码目录分离，避免升级 skill 时抹掉。
- 台账写盘用 tmp+rename，防半截 JSON。

## 2026-11 本轮确认
- BOSS 弹窗聊天使用 `textarea.input-area` / `.send-message`；聊天页 contenteditable 需触发 `input` 事件激活发送按钮，再点 `.btn-send`。
- 公司名 trim 后为空白时不参与公司去重。
- out 旧批次已备份并清理；今后每次新搜索、新投递，不复用旧清单。
