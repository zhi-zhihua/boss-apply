# 改造契约：修复昨天遗留问题（lead 决策版）

## 目标
只改 4 个脚本行为，不动整体架构。所有改动最小化、可验证。

## 改动 1：公司级去重（apply.mjs）
- 在 profile.json 增加可选字段 `dedupeByCompany`（布尔，默认 true）。
- 主循环里，除了按 jobId 跳过，再按**公司名**判断：若 `ledger.applied` 里已有任意条目的 `company` 与当前 `job.company` **完全相等**（trim 后），则跳过，记 `status='skipped-company'`，note 注明"该公司已投过 X 岗"。
- `dedupeByCompany === false` 时关闭此行为（保持原样，允许同公司不同岗位）。
- 跳过逻辑放在现有 `if (Object.hasOwn(ledger.applied, jobId))` 判断**同一 else 分支之前**，作为一个新的 else-if。结构：
  ```
  if (台账有jobId) { skipped-ledger }
  else if (profile.dedupeByCompany!==false && 台账有同公司) { skipped-company }
  else { 正常投递 }
  ```
- 不改动现有 else 投递分支的任何代码。

## 改动 2：uncertain 也记台账（apply.mjs）
- 现状：`status==='sent'` 才写台账，`uncertain` 不写，导致下批重跑当新岗再试。
- 改为：`sent` 和 `uncertain` **都写台账**，但 stage 不同：sent→`stage:'greeted'`，uncertain→`stage:'uncertain'`。
- 在台账去重判断里，`stage:'uncertain'` 的条目**默认也跳过**（状态记 `skipped-uncertain`），除非用户在 profile 里设 `retryUncertain: true`。
- 这样避免"实际已发出但下批又发一遍"。
- `uncertain` 默认跳过；可在 profile 设置 `retryUncertain: true` 重试。若确认消息未发出，也可手动删除 ledger.json 里该 jobId 条目后重投。

## 改动 3：清理旧批次清单（不代码，纯文件操作）
- 删除 `~/.boss-apply/out/` 下所有历史批次 JSON（批量投递*.json、今日投递*.json、今日-*.json、投递-*.json、各城市-关键词.json 等），**保留** `apply-results.json`（最近结果）即可。
- 保留台账 ledger.json 不动。
- 目的：杜绝"误用旧清单重投"。今后每次投递前现搜索现投，只用一个批次文件。

## 改动 4：profile.example.json 补字段说明
- 在 assets/profile.example.json 加 `dedupeByCompany: true` 和 `retryUncertain: false`，并在 README.md 的"使用流程"里补一段公司级去重与 uncertain 台账的说明。

## 约束
- 不重构嵌套 else（保持现状，只在指定位置插入 else-if）。
- 改完必须 `node --check` 通过。
- 不连真实浏览器测试（lead 会单独验证）。
