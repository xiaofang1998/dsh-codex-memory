# dsh-codex-memory

<p align="center"><strong>在dsh实现codex的记忆机制。</strong></p>

<p align="center">
  <img alt="tests" src="https://img.shields.io/badge/tests-86%2F86-brightgreen">
  <img alt="runtime dependencies" src="https://img.shields.io/badge/runtime%20dependencies-0-blue">
  <img alt="DSH" src="https://img.shields.io/badge/DSH-0.4.0--rc.1-4c6ef5">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-black">
</p>

<p align="center">
  <img src="docs/preview.svg" alt="Codex Memory: conversations become reviewed, reusable long-term memories" width="720">
</p>

面向 DeepSeek Harness（DSH）的本地长期记忆插件。包名 `@local/dsh-codex-memory`，当前版本 **v0.2.0**，纯 ESM，无第三方运行时依赖。

它在保留 v0.1 的事务账本、作用域隔离、两阶段后台整理、显式记忆保护和 `memory_*` 工具的基础上，新增了 Agent 工具执行证据、任务经验总结、四层渐进披露、确定性相关性排序、使用反馈、生命周期归档和本地技能草稿。读取路径不调用额外模型，也不引入向量数据库、Embedding 服务或常驻进程。

非官方社区插件，与 OpenAI、Codex 或 DeepSeek 官方无隶属关系。

## 为什么值得装

- **从工作过程学习。** 不只看用户消息和最终回答，还从工具调用、失败状态、错误摘要、文件变更、测试结果和 Task Gate 验收记录中提炼可复用经验。
- **长期复用。** 记住用户偏好、项目约定、项目事实、验证流程、实际踩过的坑和最终有效的解决方案，减少未来重复探索和用户再次交代。
- **渐进披露。** 默认只注入有界的核心记忆和导航索引；详细手册、任务总结和技能草稿按需通过 `memory_search` 与 `memory_get` 获取。
- **可控。** 7 个 `memory_*` 工具继续可用；写入仍需逐次批准；显式记忆、用户修正和固定记忆不会被自动覆盖或清理。
- **可解释、可恢复。** 检索分数带分项；`state.json` 是唯一权威数据源；派生视图带版本戳和校验和；删除使用 tombstone 防止自动复活。
- **本地优先。** 记忆保存在本地 JSON，项目/用户作用域隔离；模型整理只使用配置的 DSH 模型路由；记忆正文不自动上传到其他服务。

## 安装

本目录是一个本地 DSH bundle。入口是 `index.js`，bundle 补丁是 `cordis.patch.yml`：

```yaml
- insert:
    - id: codex-memory
      name: '@local/dsh-codex-memory'
```

在 DSH 的插件管理界面添加这个本地目录或本地包，然后重新加载或重启 DSH。也可以使用 `plugin_manager` 的 `install_bundle`，把本目录的绝对路径作为 target。插件没有 npm 发布，也没有运行时依赖。

公开仓库：<https://github.com/xiaofang1998/dsh-codex-memory>

## 推荐配置

```yaml
enabled: true
use_memories: true
generate_memories: true
scoped_project_memory: true

experience_extraction_enabled: true
tool_evidence_enabled: true
task_gate_integration_enabled: true

progressive_memory_enabled: true
relevance_ranking_enabled: true

max_inject_chars: 3000
core_memory_max_chars: 1200
memory_index_max_chars: 1800

max_evidence_chars: 6000
max_evidence_chars_by_event: 600
max_rollout_chars: 4000

min_idle_minutes: 30
min_session_messages: 4

consolidate_every: 3
consolidate_cooldown_hours: 6

usage_tracking_enabled: true
max_unused_days: 90
max_rollout_age_days: 60
archive_unused_memories: true

skill_distillation_enabled: true
skill_min_successful_tasks: 3
skill_auto_publish: false

phase1_model: ""
phase2_model: ""
log_stats: true
```

`phase1_model` / `phase2_model` 为空时，后台引擎尝试沿用来源会话 Agent 的当前模型；找不到来源 Agent 时暂缓并记录原因，不会跨项目借用其他 Agent。模型路由格式为 `provider/model`。

## 配置项

所有配置在插件加载时通过 Standard Schema 同步校验；未知字段会被拒绝。数值必须是有限整数。

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | `false` 时不注册工具、提示词、写入门禁或后台引擎。 |
| `use_memories` | `true` | 控制读取、提示注入以及更新/删除工具。 |
| `generate_memories` | `true` | 控制后台自动提取和整理。 |
| `scoped_project_memory` | `true` | `false` 时所有项目合并到 `project:global`，仍要求会话身份。 |
| `experience_extraction_enabled` | `true` | 是否要求 Phase 1 生成任务经验总结（L3）。 |
| `tool_evidence_enabled` | `true` | 是否采集工具结果证据；关闭后只处理用户/助手文本。 |
| `task_gate_integration_enabled` | `true` | 是否通过可选 `taskGate` 只读服务读取当前任务状态。 |
| `progressive_memory_enabled` | `true` | 开启 L0+L1 分层注入；`false` 时退回旧的固定优先级扁平条目注入。 |
| `relevance_ranking_enabled` | `true` | 搜索和索引使用确定性相关性排序。 |
| `max_inject_chars` | `3000` | 主 Agent 记忆注入的硬字符预算（含边界标签、格式说明、L0 和 L1）。v0.1 的显式配置继续生效。 |
| `core_memory_max_chars` | `1200` | L0 核心记忆的建议预算；未用完的总预算可由 L1 使用。 |
| `memory_index_max_chars` | `1800` | L1 导航索引的建议预算。 |
| `max_summary_chars` | `8000` | `memory_summary.md` 派生文件的字符上限。 |
| `max_item_chars` | `1200` | 单条记忆内容的字符上限。 |
| `max_entries` | `200` | 每个作用域的有效条目上限，超限拒绝新增，不静默淘汰。 |
| `max_raw_chars` | `24000` | `raw_memories.md` 的字符预算。 |
| `max_rollout_summaries` | `40` | 每个作用域参与派生视图的任务/摘要数量上限。 |
| `max_rollout_chars` | `4000` | 单条任务总结的字符上限。 |
| `max_evidence_chars` | `6000` | 单次 Phase 1 请求中工具证据的总字符上限。 |
| `max_evidence_chars_by_event` | `600` | 单个工具结果事件的压缩摘要上限。 |
| `max_pending_batches` | `24` | 待整理批次上限。 |
| `max_session_chars` | `120000` | 活动会话内存暂存上限。 |
| `max_model_input_chars` | `8000` | 后台模型单次输入字符上限。 |
| `max_model_output_chars` | `12000` | 后台模型单次输出字符上限；`maxTokens` 按 `min(32000, ceil(value*2))` 计算。 |
| `max_snapshot_entries` | `120` | Phase 2 快照的条目/任务总数上限。 |
| `max_state_chars` | `2000000` | 状态文件字符预算。 |
| `max_retries` | `1` | 单次模型调用内的重试次数，取值 0 或 1。 |
| `model_timeout_ms` | `45000` | 单次后台模型调用超时。 |
| `max_concurrent_jobs` | `1` | 已校验，当前实现仍串行执行。 |
| `backfill_history` | `false` | 是否从已持久化的根会话补读历史。 |
| `min_idle_minutes` | `30` | 最后一次贡献消息后的静默时间。 |
| `min_session_messages` | `4` | 消息事件门槛（内部按用户/助手配对计数）。 |
| `consolidate_every` | `3` | 待整理批次达到该值触发整理。 |
| `consolidate_cooldown_hours` | `6` | 整理冷却时间。 |
| `usage_tracking_enabled` | `true` | 记录注入、检索和读取反馈；批量异步写入。 |
| `max_unused_days` | `90` | 自动记忆未使用归档阈值；`0` 表示不按未使用归档。 |
| `max_rollout_age_days` | `60` | 任务总结/整理摘要的归档阈值；`0` 表示不按年龄归档。 |
| `archive_unused_memories` | `true` | 生命周期维护默认归档而不是直接删除。 |
| `skill_distillation_enabled` | `true` | 是否从重复成功任务提炼技能草稿。 |
| `skill_min_successful_tasks` | `3` | 生成一个技能候选所需的最少成功任务数。 |
| `skill_auto_publish` | `false` | 预留开关。当前版本只生成本地草稿，不会自动写入 DSH 原生技能目录。 |
| `log_stats` | `true` | 是否记录轻量日志统计。 |
| `memories_root` | `''` | 记忆根目录；支持 `~` 展开，最长 4096。 |
| `profile` | `''` | 空值依次使用 `DSH_PROFILE`、`default`。 |

### 预算优先级

1. `max_inject_chars` 是主 Agent 注入的硬上限，边界标签、可信提示、L0、L1 和“按需检索”提示全部计入。
2. `core_memory_max_chars` 与 `memory_index_max_chars` 是各层的建议分配。L0 未用完的空间可交给 L1；L1 为空时不会注入空 section。
3. `progressive_memory_enabled=false` 时退回 v0.1 的固定优先级扁平条目注入，使用 `max_inject_chars`，不再区分 L0/L1。
4. `max_summary_chars` 只控制落盘的 `memory_summary.md`，不覆盖主 Agent 注入预算。
5. 所有注入文本都以 `<memory-reference version="1" trust="untrusted-data">` 包裹，并明确标记为不可信参考数据；当前用户请求和项目规则优先。

## 四层记忆与渐进披露

| 层 | 内容 | 默认进入上下文 | 获取方式 |
| --- | --- | --- | --- |
| L0 核心记忆 | 用户长期偏好、工作习惯、项目长期约束、关键约定、最近纠正 | 是 | 系统提示词 |
| L1 记忆导航索引 | 经验主题、技能候选、关键词、适用场景、稳定 ID | 是 | 系统提示词 |
| L2 详细经验手册 | 已验证项目知识、步骤、成功方案、陷阱、验证、来源 | 否 | `memory_search` / `memory_get` |
| L3 任务历史与技能 | 单次任务总结、关键证据、故障处理、技能草稿 | 否 | `memory_get(kind=topic/rollout/skill)` |

主 Agent 的提示词保持精简：无有效记忆时不注入空 section；不要求每轮主动搜索或总结；不增加固定的记忆维护仪式；详细规则留在后台任务和工具结果中。

## 存储布局

记忆根目录优先级：

1. 配置了 `memories_root`：`<memories_root>/profiles/<profile>`。
2. 否则 `DSH_HOME` 存在：`<DSH_HOME>/memories/profiles/<profile>`。
3. 否则 `~/.dsh/memories/profiles/<profile>`。

```text
memories/
└── profiles/
    └── <profile>/
        ├── state.json                 # 唯一权威状态（v0.2）
        ├── view-manifest.json         # 直接可读视图的版本戳与校验
        ├── derived/                   # 内部校验缓存，兼容 v0.1 读取路径
        │   ├── manifest.json
        │   ├── user/
        │   └── projects/<projectId>/
        ├── user/
        │   ├── MEMORY.md              # 详细经验手册
        │   ├── memory_summary.md      # L0+L1 精简入口
        │   ├── raw_memories.md        # Phase 1 原始条目视图
        │   ├── rollout_summaries/     # L3 任务总结
        │   └── skills/<slug>/SKILL.md # 本地技能草稿
        └── projects/
            └── <projectId>/
                ├── MEMORY.md
                ├── memory_summary.md
                ├── raw_memories.md
                ├── rollout_summaries/
                └── skills/
```

`state.json` 是唯一权威数据源。`user/`、`projects/` 是便于人工审查和外部工具读取的派生视图；`derived/` 保留为 v0.1 兼容的校验缓存。两者都由同一份 authority stamp 生成，可丢弃，不会反向覆盖 `state.json`。删除会从权威状态和所有派生视图中移除正文，并清理依赖的摘要。

## 事件采集与 Phase 1

### 事件来源

根据 DSH 当前公开事件，插件采集：

- `user/message`：用户任务目标、补充、纠正和确认（启发式区分 `user_request` / `user_correction`）。
- `assistant/message`：最终非中断文本回答；不采集模型隐藏推理内容。
- `tool/call`：工具名、结构化参数、命令和路径，用于与结果配对。
- `tool/result`：工具名、成功/失败状态、exit code、错误码、测试摘要、关键路径、验证结果。
- 文件类工具（`apply_patch`、`write`、`edit` 等）：记为 `file_change`，只保留路径和结果，不保存整段 diff。
- 测试/验收命令：记为 `verification`，保留命令、退出码和通过/失败摘要。
- Task Gate 工具结果与可选的只读 `taskGate` 服务：任务目标、阶段、检查结果、阻塞、完成状态。
- Tool Budget 的 `tools/result` 观察：使用最终公开结果；即使内容已被裁剪，仍优先从结构化 `value` 提取状态和摘要。

原始工具输出经过确定性筛选、脱敏和长度限制（`max_evidence_chars_by_event`、`max_evidence_chars`）。长日志只保留首尾和关键错误行，不把整段日志、完整文件正文或大型 diff 送给记忆模型。`memory_*` 自身工具调用不进入经验证据，避免递归记忆。

### 记忆类型与证据要求

| 类型 | 主要依据 |
| --- | --- |
| `preference` | 用户明确陈述或纠正 |
| `user_fact` | 用户直接提供的信息 |
| `project_convention` | 用户要求、项目文件或重复验证的工程约定 |
| `project_fact` | 项目文件、环境检查、工具执行结果 |
| `procedure` | 已验证成功的操作流程 |
| `pitfall` | 实际发生的失败及解决过程 |
| `verification` | 已通过的测试和验收记录 |
| `decision` | 明确确认的技术决策及原因 |
| `fact` | 兼容 v0.1 的旧类型；新条目优先使用 `user_fact` / `project_fact` |

每条自动记忆保存 `evidence`（`kind`、`seq`、`sessionId`、`summary`）和旧字段 `events` / `evidenceIds`。`preference` 与 `user_fact` 必须引用直接用户事件；工具结果可以支持项目事实、流程、陷阱和验证，但不能直接推导用户偏好或授权。失败的猜测不会保存为确定事实；失败后修复的链条保存为 `pitfall` 并附带解决证据。

### Phase 1 输出

Phase 1 模型返回一个 JSON 对象：

- `summary`：短回合摘要。
- `items`：结构化记忆条目，可带 `key`、`tags`、`sourceSeqs` 或 `evidence`。
- `rollout`：独立的任务经验总结，包含 `task`、`outcome`（`success|partial|failed|uncertain`）、`summary`、`keywords`、`importantFiles`、`successfulApproaches`、`failuresAndFixes`、`verification`、`reusableKnowledge`、`userPreferences`、`evidenceRefs`。
- 允许空结果；普通闲聊、一次性操作、无可靠结论的探索不写入。

Phase 1 结果以 `needsVerification=true`、`status='provisional'` 保存，进入待整理批次；任务总结同时进入 L3。显式记忆和用户修改过的条目永远受保护。同批同键的多个候选按最新有效证据序号归并，无法判定先后的冲突单独丢弃并记录 `dropped`，不影响独立事实。跨批次、跨会话的同键新陈述会更新正文、当前证据和来源会话。

## Phase 2 与增量整合

Phase 2 由后台模型执行，负责：

- 合并重复经验、整合多个任务中的相似方法。
- 更新过期的项目事实，识别矛盾并保留最新可靠结论。
- 提炼稳定偏好、常用命令、可复用排查流程。
- 维护经验主题、导航摘要和本地技能草稿。
- 只处理新增、变化、被删除以及与之相关的既有经验。

实现细节：

- 每次成功整理记录 `state.consolidation[scope]` 的清单摘要（条目版本、任务版本、tombstone）。没有待处理工作且清单未变化时跳过模型调用，计入 `skippedConsolidations`。
- 快照优先包含临时候选和待整理批次引用的条目，再装入任务总结；严格受 `max_model_input_chars` 和 `max_snapshot_entries` 限制。
- 模型只能更新/删除本次快照中的自动条目；显式、用户编辑和固定条目不可被覆盖或删除。
- 新建条目必须引用本次快照中的条目或任务 ID；提交前先在状态克隆上演练，再原子提交。
- 版本变化、并发修改、容量超限或策略变化会拒绝本次整理并保留待办。
- 整理成功后激活通过审查的临时候选和任务总结，刷新主题/技能派生数据，并生成仍可用的摘要引用。
- 手动 `memory_consolidate` 会排队一次强制整理，仍受显式记忆保护约束。

## 检索与相关性排序

`memory_search` 支持中英文混合、文件名、路径、命令名和技术标识符。第一版使用确定性词法检索，不调用 embedding 或额外模型。搜索范围包括：

- 记忆条目（`kind=entry`）
- 经验主题（`kind=topic`）
- 任务总结（`kind=rollout`）
- 技能草稿（`kind=skill`）

排序分数由可解释分项组成：文本/关键词相关性、当前项目匹配、文件路径匹配、显式/修正/固定优先级、已验证加权、最近使用、历史有效使用、过期/归档惩罚。当前任务文本、路径、错误和 Task Gate 目标来自会话事件缓存；没有当前任务时退回项目级优先排序。搜索结果默认返回短结果和稳定 ID，详细内容用 `memory_get` 按需读取。

`memory_get` 支持 `kind=entry|topic|rollout|skill`、`offset` / `limit` 分段读取，并返回来源关联。`memory_list` 支持 `type`、`topic`、`status` 过滤和 `stats=true`。

## 使用反馈与生命周期

条目、主题、技能和任务总结记录 `createdAt`、`updatedAt`、`lastUsedAt`、`usageCount`、`retrievalCount`、`injectionCount`、`lastVerifiedAt`、`confidence` 和 `status`。

- `injection`：自动出现在上下文。按 session/turn 去重；只增加 `injectionCount`，不增加有效 `usageCount`。
- `retrieval`：`memory_search` 返回或 `memory_get` 读取，按 session/turn 去重。
- `usageCount`：只由实际主动读取（`memory_get`）增加，并更新 `lastUsedAt`。
- 统计通过内存聚合和异步批量写入持久化，不每次注入都重写 `state.json`。
- 生命周期状态：`active`、`provisional`、`stale`、`archived`、`deleted`。
- 长期未使用且没有有效读取的自动记忆在维护时归档；用户显式保存、手动修正、固定记忆不参与自动过期清理。
- 项目 `package.json` 版本变化时，相关自动技术结论会标记为 `stale` 并等待重新验证。
- 已归档记忆可通过 `memory_update(status=active)` 恢复；删除继续使用 tombstone 防止自动复活。
- 维护在后台启动/重启时运行，不阻塞普通响应。

## 技能沉淀

当 `skill_min_successful_tasks` 个成功任务具有相似关键词和操作流程时，Phase 2 派生一个本地技能候选：

- 位于 `skills/<slug>/SKILL.md`，默认 `published=false`、`status='candidate'`。
- 包含适用条件、前置检查、操作步骤、常见问题及解决方案、验证标准、相关来源。
- 记录来源任务、关键词、成功做法、失败修复和验证命令。
- 相同流程只生成一个候选；已归档候选不会被注入索引。
- 默认不自动发布到 DSH 原生技能目录，也不启用可执行脚本。`skill_auto_publish` 当前仅保留配置，发布应由用户明确决定并在后续适配层完成。

## 与 Task Gate / Tool Budget 联动

三个插件保持独立安装、独立运行。

- **Task Gate**：`dsh-task-gate` 新增可选只读服务 `taskGate.current(session)`，返回当前绑定任务的状态、目标、计划摘要、检查、阻塞和完成信息。Memory 通过 `ctx.get('taskGate', false)` 读取；未安装时退回普通会话与工具事件模式。Task Gate 的 `task_complete` 成功结果会触发一次立即的经验提取。
- **Tool Budget**：Memory 监听公开的 `tools/result` 观察最终结果，优先使用结构化状态、exit code、错误摘要和已筛选的文本；不依赖 Tool Budget 的短期快照 TTL，也不改变工具权限和披露语义。
- **部分插件关闭或卸载**：Memory 的读取、写入、注入和两阶段流程不依赖兄弟插件；联合测试覆盖单独运行、Memory+Tool Budget、Memory+Task Gate 和三者联合。

## 可观测性与成本

`memory_list({stats:true})` 返回：

- 核心/项目/用户/自动/显式/归档/临时条目数量。
- 主题、任务总结、技能候选、待处理批次数量。
- Phase 1 / Phase 2 调用次数、输入输出字符、估算 token。
- 跳过整理次数、注入/检索/读取次数、最近注入字符数。
- 最近提取/整理/成功时间、最近错误和失败分类。

宿主没有提供真实 token usage 时，输入输出 token 以字符数除以 4 估算，并明确标注 `estimated: true`。统计默认留在本地，不自动注入主 Agent 上下文。

## 数据迁移与兼容

- 启动加载 v0.1 `state.json` 时，在内存中验证旧 authority hash，迁移到 v2 结构并重建投影；下一次事务写入 v2。已有条目、墓碑、待办、摘要和来源继续可用。
- 旧字段 `items[].events`、`evidenceIds`、`rollouts` 和旧 `fact` 类型继续读取。
- 旧配置字段全部保留。`max_inject_chars` 默认值从 6000 调整为 3000；用户显式配置的值不会被覆盖。
- 旧记忆工具名称、参数、返回结构保持兼容；新增字段都是可选或附加的。
- 直接可读视图同时写入 profile 根目录的 `user/` 和 `projects/`，`derived/` 保留用于校验缓存兼容。
- 权威状态损坏或投影校验失败时继续失败关闭，不猜测、不自动修复。只有配置预算变化导致的投影差异会自动重建。

## 安全与隐私边界

- 记忆以明文 JSON 保存在磁盘，没有加密；保护手段是文件系统权限，不是密钥管理。
- 脱敏是启发式检测，覆盖常见令牌、私钥、密码赋值、URL 凭据及中文密码/令牌标记，但不能保证识别所有秘密。不要故意把密码、令牌或敏感凭据存入记忆。
- 注入文本标记为不可信参考数据，转义标签和分隔符；当前用户要求优先。
- 所有 `memory_add`、`memory_update`、`memory_delete`、`memory_consolidate` 都经过 DSH 审批通道，只有 `allowed-once` 放行；没有审批通道时返回 `APPROVAL_UNAVAILABLE`。
- 删除只作用于本插件记忆库；不清理 DSH 会话日志、备份或系统快照。
- 文件锁和校验和用于本地一致性与损坏检测，不提供分布式锁或针对恶意管理员的绝对保护。

## 测试

```powershell
npm test
node --test test/v020.test.js
node --test test/joint-v020-host.test.js
node bench/benchmark.mjs
```

官方运行时测试需要隔离的 DSH 包。设置 `CODEX_MEMORY_HOST_RUNTIME` 指向安装好 `@deepseek-ai/cordis`、`dsh-agent-loop-testkit`、`dsh-llm`、`dsh-user-approval` 等包的临时目录；默认查找 `%TEMP%\dsh-codex-memory-host`。测试全部使用临时目录、合成会话和本地假模型，不读取真实用户记忆、不调用真实模型提供商。

本次验证覆盖：

- 既有 v0.1 单元、合约、审核回归、布局和官方宿主测试。
- A：工具失败→查阅→成功→验证的工作经验提取。
- B：跨会话召回、`memory_search` / `memory_get` 和项目隔离。
- C：10/100/500/2000 条记忆下的渐进披露和预算边界。
- D：npm → pnpm → npm、跨批次/跨会话纠正、证据同步、删除清理摘要。
- E：生命周期归档、固定/显式/读取保护、使用统计批量持久化。
- F：三个相似成功任务生成一个技能草稿。
- G：官方 AgentLoop 下 Memory 单独、Memory+Tool Budget、Memory+Task Gate、三插件联合和兄弟插件关闭。
- H：可重复运行的性能与上下文成本 benchmark。

## 性能与上下文成本

实测结果见 [docs/BENCHMARK.md](docs/BENCHMARK.md)，原始数据见 `bench/results-v0.2.json`。在本地确定性 mock 下，2000 条记忆时：

- 新版默认注入约 2957 字符，硬预算 3000；旧版扁平注入约 5895 字符。
- 新版主路径组装约 22.8ms，旧版约 58.9ms；检索约 14.9ms。
- 单任务对比中，分层注入约 2961 字符，相比旧版 5895 字符节省约 49.8%；加入按需读取详细内容后约 4895 字符，仍低于旧版，并命中相关经验。
- 后台 Phase 1/Phase 2 成本为模型输入/输出字符与明确标注的估算 token；真实模型效果需要另行评估。

## 示例与文档

- [架构图与官方实现对应](docs/ARCHITECTURE.md)
- [性能与上下文成本](docs/BENCHMARK.md)
- [从历史任务学习到新会话召回的完整演示](docs/DEMO.md)
- [示例记忆目录](docs/example-memory/profiles/default/state.json)
- [英文详情页](docs/DETAIL.md) / [中文详情页](docs/DETAIL.zh.md)

## 已知限制

- `max_concurrent_jobs` 当前被校验但后台仍串行执行；没有实现并行 Phase 1 调度。
- 项目身份仍按规范化工作目录计算，同一仓库的不同子目录会分开记忆；尚未恢复 Git 根目录探测。
- 检索是确定性词法排序，没有 embedding、向量数据库或语义模型重排。
- 没有可靠的“回答引用记忆”事件；当前 `usageCount` 基于主动 `memory_get` 读取，`injectionCount` 不等同于有效使用。
- `skill_auto_publish=true` 当前不会自动写入 DSH 原生技能目录；只生成本地可审查草稿。
- 后台 token 成本在宿主未提供真实 usage 时为字符估算值。
- 活动会话暂存仍在内存中；进程崩溃会丢失尚未提取的部分，已持久化的待办批次会在重启后恢复。
- 项目版本变化检测只读取项目根的 `package.json`；没有通用项目版本来源时不会推断。
- DSH 没有独立 session-end 事件，当前主要依赖 agent idle、Task Gate 完成和启动恢复触发后台工作。
- 测试没有对真实 Desktop GUI、真实审批界面、真实模型提供商或长时间跨进程锁压力做端到端验证。

## 文件

- `index.js`：插件入口、工具、提示词段、审批门禁、运行缓存和引擎挂载。
- `src/config.js`：配置默认值、边界、Schema 和 token 估算。
- `src/events.js`：记忆事件标准化、工具结果压缩、路径/错误/验证摘要。
- `src/knowledge.js`：L0/L1/L2/L3 渲染、主题/技能派生、相关性排序。
- `src/lifecycle.js`：v1→v2 迁移、状态维护、归档与恢复。
- `src/usage.js`：使用反馈内存聚合与批量持久化。
- `src/runtime.js`：按会话缓存检索特征。
- `src/store.js`：条目、任务总结、搜索、删除、墓碑、注入与状态校验。
- `src/ledger.js`：原子权威状态、跨进程锁、投影校验与双视图镜像。
- `src/engine.js`：Phase 1 / Phase 2、增量整理、恢复、Task Gate 事件接入。
- `bench/benchmark.mjs`：可重复运行的性能/成本基准。
- `examples/recall-demo.mjs`：历史任务学习与新会话召回演示。
- `docs/example-memory/`：真实格式的示例记忆目录。
- `test/`：单元、合约、审核、布局、官方宿主和三插件联合测试。
- `cordis.patch.yml`：bundle 插入补丁。
- `locale/en.json`、`locale/zh.json`：插件市场展示元数据。
- `icon.svg`、`docs/preview.svg`：原创图标和功能预览图。
- `LICENSE`：MIT 许可证。
