# v0.2.1 记忆系统架构

默认流程由 `src/policy.js` 筛选可长期复用的候选，`src/grounding.js` 可读取 Task Gate 的执行事实。后台审核先处理新候选和同项目的少量相关条目。核心与导航预算分别为 1200 和 800 字符，总上限 3000 字符。

下文同时描述可选的扩展流程。任务总结、技能蒸馏和动态索引排序分别受 `experience_extraction_enabled`、`skill_distillation_enabled` 和 `relevance_ranking_enabled` 控制，三项默认关闭。主动搜索仍会计算相关性。

## 目标

让 Agent 跨 session 积累用户偏好、项目知识、工作经验、失败教训和验证流程，在未来类似任务中减少重复探索、工具调用和上下文消耗。主 Agent 提示词保持精简，复杂的抽取、整合、维护和派生交给后台任务。

## 总览

```mermaid
flowchart LR
  subgraph Main["主对话路径（同步、轻量）"]
    EV[Session 事件<br/>user / assistant / tool / task] --> RC[RetrievalCache<br/>任务文本、路径、错误]
    EV --> SP[systemPrompt 组装]
    RC --> SP
    SP --> SEL[selectCore + selectIndex<br/>确定性排序与预算]
    SEL --> INJ["L0 + L1 注入<br/>&lt;memory-reference&gt;"]
    MT[memory_search / get / list] --> STORE[(state.json)]
    INJ --> USAGE[UsageTracker<br/>内存聚合]
    MT --> USAGE
  end

  subgraph BG["后台引擎（异步、模型调用）"]
    IDLE[agent idle / Task Gate 完成 / 手动整理] --> P1[Phase 1<br/>事件 → items + rollout]
    P1 --> PEND[(pending 批次)]
    PEND --> P2[Phase 2<br/>增量清单 + 有界快照]
    P2 --> STORE
    P2 --> KNOW[buildTopics / buildSkills]
    MAINT[启动/重启维护] --> LIFE[归档、stale、项目版本]
    LIFE --> STORE
  end

  STORE --> VIEW[派生视图<br/>memory_summary / MEMORY / raw / rollout_summaries / skills]
  STORE --> USAGE
  USAGE -->|批量异步| STORE
  VIEW --> PROJ[user/ + projects/ 可读视图]
  VIEW --> DER[derived/ 校验缓存]
```

### 数据权威与一致性

- `state.json` 是唯一权威数据源，包含条目、墓碑、待处理批次、任务总结、主题、技能、使用统计、整理清单和会话 watermark。
- 每次写入在短临界区文件锁内完成，原子替换并刷新磁盘；提交后生成派生视图的版本戳、内容摘要和 `authorityHash`。
- `derived/` 与 profile 根目录的 `user/`、`projects/` 是同一 authority stamp 的只读镜像。读取时校验 manifest 和内容摘要，不匹配则失败关闭。
- 删除会移除正文、依赖摘要、任务/主题/技能派生数据，并写入不含正文的 tombstone；自动写入不能复活已删除内容。

## 四层记忆

| 层 | 模块 | 默认进入上下文 | 预算 | 数据来源 |
| --- | --- | --- | --- | --- |
| L0 核心记忆 | `selectCore` | 是 | `core_memory_max_chars` | 显式偏好、最近纠正、固定记忆、关键项目约定 |
| L1 导航索引 | `selectIndex` / `buildTopics` / `buildSkills` | 是 | `memory_index_max_chars` | 主题、技能候选、关键词、稳定 ID |
| L2 经验手册 | `buildManual` / `MEMORY.md` | 否 | 按需读取 | 已验证条目、步骤、陷阱、验证、来源 |
| L3 任务历史与技能 | `taskMarkdown` / `skillMarkdown` / `rollout_summaries/` / `skills/` | 否 | 按需读取 | Phase 1 任务总结、来源证据、技能草稿 |

`max_inject_chars` 是 L0+L1 与格式/信任边界的总硬上限。L0 未用完的预算可由 L1 使用；两层都没有有效内容时不注入空 section。`progressive_memory_enabled=false` 时退回旧版固定优先级扁平注入，便于兼容和基准对比。

## 后台流程

### Phase 1：从 Agent 工作过程提炼经验

1. 从 DSH session 事件采集用户消息、最终助手文本、工具调用、工具结果、文件变更、验证命令和任务结果；不采集隐藏推理。
2. 工具结果在进入模型前做确定性压缩：保留工具名、状态、exit code、错误摘要、测试结果、关键路径和有限首尾日志，丢弃长日志中部、完整文件正文和大型 diff。
3. 同一批次按用户/助手配对建立有界快照，附加 Task Gate 只读状态（如果可用），受 `max_model_input_chars` 与 `max_evidence_chars` 限制。
4. 模型返回 `items` 和可选的 `rollout` 任务总结。允许空输出。
5. 校验证据序号与类型：`preference` / `user_fact` 只能引用用户事件；其他类型可引用工具、文件、验证和任务事件。失败的猜测不会保存为事实。
6. 同批同键候选按最新有效来源归并；无法判定顺序的冲突丢弃并记录。跨批次/跨会话同键新陈述更新正文、当前证据和来源会话。
7. 临时候选与任务总结持久化到 pending 批次，随后由 Phase 2 审查。

### Phase 2：增量跨会话知识整合

1. 每个作用域维护整理清单：条目 ID/版本、任务 ID/版本、tombstone 集合的摘要。
2. 没有待处理工作且清单未变化时跳过模型调用，计入 `skippedConsolidations`。
3. 从 pending 批次、临时候选、变化条目和任务总结构造有界快照；旧版本显式/用户编辑/固定条目不会进入可修改集合。
4. 模型可创建、更新、删除自动条目，合并重复经验、解决矛盾、更新过期事实，并把多个任务的相似流程整合为 procedure/pitfall/decision。
5. 新条目必须引用本次快照中的条目或任务 ID；所有 ID 和版本在提交时再次校验。
6. 提交前在状态克隆上演练容量与约束，再原子应用到权威状态；成功后激活临时候选和任务总结，刷新主题/技能并记录新清单。
7. 每次成功整理生成仍引用有效条目的摘要记录，作为 L3 参考。

## 检索、使用反馈与生命周期

- `searchAllKnowledge` 在条目、主题、任务总结、技能草稿上执行确定性关键词检索与相关性排序。
- 排序分项：文本匹配、当前任务上下文、项目匹配、文件路径、显式/修正/固定优先级、验证状态、最近使用、历史使用、过期惩罚。
- 当前任务特征来自 `RetrievalCache`（最近用户文本、路径、错误、cwd）和 Task Gate 目标；系统提示词组装阶段不调用模型、不写状态。
- `UsageTracker` 在内存中聚合 injection / retrieval / read 计数，按 session/turn 去重，后台批量写入。自动注入只增加 `injectionCount`，有效 `usageCount` 只由主动 `memory_get` 增加。
- `maintainState` 在启动/重启时归档长期未用自动条目、旧任务/摘要，并在项目 `package.json` 版本变化时把相关自动技术结论标为 `stale`。显式、用户修正和固定记忆受到保护。
- 归档可恢复，删除使用 tombstone；删除同时清理依赖的摘要和主题/技能派生数据。

## 技能沉淀

`buildSkills` 对成功任务按关键词相似度聚类；达到 `skill_min_successful_tasks` 后生成一个候选，聚合适用条件、步骤、失败修复、验证和来源。候选默认 `status='candidate'`、`published=false`，保存在本地 `skills/<slug>/SKILL.md`，不会自动写入 DSH 原生技能目录。

## 与 OpenAI Codex 官方公开实现的对应关系

| OpenAI Codex 公开实现 | DSH v0.2.0 对应 | 差异与取舍 |
| --- | --- | --- |
| `codex-rs/memories/README.md`：启动时异步运行 Phase 1 → Phase 2 | `MemoryEngine` 在 session idle、Task Gate 完成、手动整理和启动恢复时运行两阶段 | DSH 无独立 session-end，主要依赖 idle 和持久化 pending 恢复 |
| Phase 1：每个 rollout 生成 `raw_memory`、`rollout_summary`、`rollout_slug` | `phase1Job` 生成 `items`、`rollout` 任务总结和 `rolloutSlug` | 保留旧 JSON 兼容，新增结构化任务总结与工具证据 |
| `stage_one_system.md`：无输出允许、证据优先、结果分类、失败教训、脱敏 | `P1_SYSTEM` 与 `src/events.js` 的确定性事件压缩 | 工具证据由 DSH 事件/工具结果接口产生，不依赖 rollout JSONL 文件 |
| `consolidation.md`：增量更新、工作区 diff、MEMORY.md、memory_summary.md、skills、rollout_summaries | `consolidateScopes` 的清单摘要、有界快照、`buildManual`、`buildMemorySummary`、`buildSkills`、`taskMarkdown` | 不强制 Git 仓库；用 state revision、版本、清单摘要和内容指纹实现增量，避免额外 Git 进程 |
| Phase 2 全局单锁、工作区差异决定是否调用模型 | `Ledger` 文件锁 + `state.consolidation[scope]` 清单；无变化跳过 | 本地单机锁，不提供分布式锁；按作用域整理 |
| 读取侧开发者指令注入、citation 解析、读取使用遥测 | `systemPrompt.section`、`memory_get` 证据/来源、`UsageTracker` | 注入保持精简；引用计数基于主动读取，未假装有可靠 citation 事件 |
| `max_unused_days`、`max_rollout_age_days`、usage 排序 | `maintainState`、`max_unused_days`、`max_rollout_age_days`、usage 字段 | 默认归档而非删除，支持恢复 |
| 记忆目录 `memory_summary.md` / `MEMORY.md` / `raw_memories.md` / `rollout_summaries/` / `skills/` | 同名文件与目录，同时保留 `derived/` 校验缓存 | 结构由 `state.json` 生成，避免手工编辑漂移 |
| 文件系统记忆工作区与快照 diff | `state.json` + projection manifest + `view-manifest.json` | 保留 DSH 的 fail-closed、HMAC tombstone、投影校验和显式审批 |

## 保留的 DSH 特有设计及原因

1. **`state.json` 单一权威。** DSH 会话日志和模型上下文不可作为可靠事务存储；状态文件让删除、版本、tombstone、预算和跨进程读取可验证。
2. **作用域由 host-owned Session 决定。** 工具参数不能伪造项目身份；项目 ID 来自会话 header 的规范化 cwd。
3. **逐次写入审批。** `memory_add/update/delete/consolidate` 经过 `tools/pre-execute`，防止模型在用户不知情时改写长期记忆。
4. **投影完整性校验。** 派生 Markdown 可读但不可信；任何手工篡改都会使读取失败关闭，避免把被改写的视图注入上下文。
5. **无模型读取路径。** 系统提示词组装只读缓存和确定性选择；不调用 embedding/重排模型，保证主路径延迟可控。
6. **无 Git/无额外常驻进程。** 只依赖本地文件、结构化状态和词法检索，降低安装与运行成本。
7. **工具证据本地化。** 与 Tool Budget 共享公开 `tools/result` 观察结果，但不依赖其短期快照 TTL；关键证据在记忆层形成脱敏摘要。
8. **可选 Task Gate 服务。** 只读 `taskGate.current(session)`，不改变任务门禁语义，缺失时自动退回普通事件模式。
