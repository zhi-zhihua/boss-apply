# SQLite 台账改造契约（lead 定稿，已按实际交付修订）

> 本文件最初定稿时的两个假设已被实施推翻，以本修订为准：
> 1. 「address 修正 company」不可行——BOSS 详情页抓到的 address 是办公地址不是公司名，
>    用它冒充公司属于数据造假。实际实现保留原始 company，不做任何推断。
> 2. 「JSON 快照兜底」升级为「**SQLite 唯一主台账**」：apply/reply/CLI 全部读写 boss.db，
>    ledger.json 仅是写库后的只读快照。JSON 与 DB 双主库会造成简历重复发送（已实测）。

## 目标
把 `~/.boss-apply/ledger.json` 升级为标准 SQLite 台账（`~/.boss-apply/boss.db`），
支持**增删查改 + 历史轨迹 + 唯一约束 + 简历发送累计证据**，脚本统一走 DB。

## 硬约束
- 只用 Node 内置 `node:sqlite`（`DatabaseSync`），Node ≥ 22，**零第三方依赖**。
- 个人数据仍放 `~/.boss-apply/`，代码目录只放逻辑。
- 每次写 DB 后自动导出 `ledger.json` 快照，保证旧读取路径不破坏。
- 投递脚本 `apply.mjs` 的**投递流程不动**，只换"台账读写"部分。

## 数据表（固定，勿改字段名）

### jobs（岗位档案）
- id TEXT PRIMARY KEY（jobId）
- jobName TEXT
- company TEXT
- address TEXT
- city TEXT
- salary TEXT
- jd TEXT
- experienceName TEXT
- degreeName TEXT
- first_seen_at TEXT
- last_seen_at TEXT

### applications（投递记录，一岗一条）
- jobId TEXT PRIMARY KEY（引用 jobs.id）
- stage TEXT（greeted / uncertain / resume_sent / replied / interview / offer / rejected / withdrawn）
- applied_at TEXT
- updated_at TEXT
- note TEXT
- UNIQUE(jobId)

### events（审计轨迹）
- id INTEGER PRIMARY KEY AUTOINCREMENT
- jobId TEXT
- type TEXT（applied / uncertain / resume_sent / replied / stage_changed / imported / note）
- message TEXT
- at TEXT

### replies（HR 回复）
- id INTEGER PRIMARY KEY AUTOINCREMENT
- jobId TEXT
- hr_name TEXT
- content TEXT
- received_at TEXT
- handled INTEGER（0/1，是否已回发简历）

## db.mjs 必须导出（其他模块按此调用）
```js
openDb(dbPath?)              // 打开并确保建表（PRAGMA journal_mode=WAL）
upsertJob(job)               // 写入/更新岗位档案（jobId, jobName, company, address, city, salary, jd, experienceName, degreeName）
recordApplication(jobId, stage, note?)   // 记录投递：写 applications + 追加 events 轨迹，并自动导出 JSON 快照
setStage(jobId, stage, note?)            // 改阶段（写 applications.updated_at + events）
getApplication(jobId)        // 查单条
listApplications(filter?)    // 查询列表（支持按 stage/company/city/keyword 过滤）
removeApplication(jobId)     // 删除投递记录（同时删对应 events 可选保留）
addReply(jobId, hrName, content) // 记回复，stage 自动转 replied
getStats()                   // { total, byStage, byCity, byCompany }
exportJson(outPath?)         // 把 applications 导出成 ledger.json 兼容结构
importFromLedger(jsonPath?)  // 从旧 ledger.json 幂等迁移
closeDb()
```

## ledger.mjs CLI（独立脚本，零依赖）
支持：
```
node scripts/ledger.mjs init
node scripts/ledger.mjs import        # 从 ledger.json 迁移（幂等）
node scripts/ledger.mjs list [--stage X] [--company X] [--city X] [--limit N]
node scripts/ledger.mjs show <jobId>
node scripts/ledger.mjs add <jobId> --jobName X --company X --city X [--stage X]
node scripts/ledger.mjs update <jobId> [--stage X] [--note X]
node scripts/ledger.mjs delete <jobId>
node scripts/ledger.mjs stats
node scripts/ledger.mjs export        # 导出 ledger.json
node scripts/ledger.mjs reply <jobId> --hr X --content X
```

## apply.mjs 接入方式（关键）
- 台账读取改为 `listApplications()` 得到 stage 表；保留 `skipped-ledger` / `skipped-company` / `skipped-uncertain` 语义。
- 公司去重现在可用真实 `company`（迁移时已用 address 修正）。
- 台账写入改为 `recordApplication(jobId, status==='sent'?'greeted':'uncertain', note)`。
- 写完后 `exportJson()` 同步生成 ledger.json 快照。
- 保留原有 profile 的 `dedupeByCompany` / `retryUncertain` 逻辑不变。
- **不改投递流程的浏览器操作代码**。

## 迁移时的公司名修正
- 迁移遍历旧台账时，若 `company` 与 `jobName` 完全相等（即被污染），则用该 jobId 在 jobs 表里的 `address` 作为 company 替代；否则保留原 company。

## 验收（审核子智能体必须实测）
1. `node --check` 三个新/改文件通过。
2. 迁移 121 条旧台账后 `stats.total === 121`，重复迁移不增加（幂等）。
3. CLI 的 list/show/add/update/delete/stats/export 全部可用。
4. 唯一约束：同一 jobId 重复 add 不报错且只有一条。
5. `apply.mjs` 只读 DB 也能正确跳过已投岗（用 dry 验证跳过计数）。
