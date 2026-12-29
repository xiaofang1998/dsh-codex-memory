# dsh-codex-memory

<p align="center"><strong>在dsh实现codex的记忆机制。</strong></p>

<p align="center">
  <img alt="tests" src="https://img.shields.io/badge/tests-43%2F43-brightgreen">
  <img alt="runtime dependencies" src="https://img.shields.io/badge/runtime%20dependencies-0-blue">
  <img alt="DSH" src="https://img.shields.io/badge/DSH-0.4.0--rc.1-4c6ef5">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-black">
</p>

<p align="center">
  <img src="docs/preview.svg" alt="Codex Memory: conversations become reviewed, reusable long-term memories" width="720">
</p>


面向 DeepSeek Harness（DSH）的本地长期记忆插件。包名 `@local/dsh-codex-memory`，纯 ESM，无第三方运行时依赖。

它提供显式记忆工具、同步提示词注入、后台两阶段自动提取与整理，以及带恢复、版本校验和并发保护的本地持久化。

> **交付状态**
> 源码、测试和文档已完成。插件已通过 `plugin_manager` 安装并启用在本机 `desktop` profile，运行中的工具列表已包含 7 个 `memory_*` 工具。测试仍只使用临时目录和合成会话，没有读取真实用户记忆、凭据或聊天记录，没有启动真实 Desktop GUI 或真实审批界面，也没有调用真实模型提供商。

## 为什么值得装

- **自动记住。** 对话结束后，DSH 会在后台提炼长期偏好、事实、流程和项目约定，不需要你手动整理。
- **不是黑盒。** 候选记忆先以 `needsVerification=true` 保存，经过第二阶段模型审查后才进入提示词；显式记忆和用户修正永远受保护。
- **随时可控。** 7 个 `memory_*` 工具支持搜索、读取、列出、新增、更新、删除和显式整理；每次写入都单独征求批准。
- **本地优先。** 记忆保存在本地 JSON，项目/用户作用域隔离，版本校验和原子持久化；损坏时失败关闭，不猜、不自动改写。

非官方社区插件，与 OpenAI、Codex 或 DeepSeek 官方无隶属关系。

## 安装

本目录是一个本地 DSH bundle。入口是 `index.js`，bundle 补丁是 `cordis.patch.yml`：

```yaml
- insert:
    - id: codex-memory
      name: '@local/dsh-codex-memory'
```

在 DSH 的插件管理界面添加这个本地目录或本地包，然后重新加载或重启 DSH。不同版本的界面入口名称可能不同。也可以使用 `plugin_manager` 的 `install_bundle`，把本目录的绝对路径作为 target。本机 `desktop` profile 已通过后者安装，结果为 `application: applied`，运行中的工具列表已包含 7 个 `memory_*` 工具。

插件没有 npm 发布，也没有运行时依赖。`package.json` 的 `files` 只包含运行和展示所需文件：`index.js`、`src`、`README.md`、`cordis.patch.yml`、`locale`、`docs`、`icon.svg` 和 `LICENSE`。

公开仓库和社区插件市场登记：

- GitHub：<https://github.com/xiaofang1998/dsh-codex-memory>
- DSH 社区插件索引 id：`dsh-codex-memory`。登记合并后，可在创意工坊/社区插件商店搜索“Codex 记忆”并从本仓库安装。
- 本仓库根目录就是可安装的 bundle；插件市场使用仓库 URL 安装，不依赖 npm 发布。没有 npm 包时，官方 Plugins -> Discover 索引不会收录该条目；创意工坊/社区商店仍可按仓库安装。

## 快速配置

插件配置是严格的 JSON 对象，未知字段会被拒绝。常用配置示例：

```json
{
  "memories_root": "C:\\Users\\you\\.dsh\\memories",
  "profile": "default",
  "use_memories": true,
  "generate_memories": true,
  "phase1_model": "deepseek/deepseek-chat",
  "phase2_model": "deepseek/deepseek-chat"
}
```

示例中的 provider/model 仅用于说明格式，实际值以你的 DSH 模型配置为准。插件使用 DSH 已经配置好的 provider 和凭据，不保存单独的 API key。如果 `phase1_model` 或 `phase2_model` 为空，会尝试使用当前会话 Agent 的模型选择；如果仍然无法确定，后台提取会跳过，不会发出模型请求。

## 配置项

| 配置项 | 默认值 | 取值范围或说明 |
| --- | --- | --- |
| `enabled` | `true` | 布尔值。`false` 时不注册工具、提示词、写入门禁或后台引擎。 |
| `use_memories` | `true` | 布尔值。控制读取、提示注入以及更新/删除工具。 |
| `generate_memories` | `true` | 布尔值。控制后台自动提取和整理。 |
| `scoped_project_memory` | `true` | 布尔值。`false` 时所有项目的记忆合并到 `project:global`，仍然需要会话身份。 |
| `backfill_history` | `false` | 布尔值。开启后从已持久化的根会话补读历史。 |
| `min_idle_minutes` | `30` | 整数，0 到 10080，单位分钟。最后一次贡献消息后的静默时间。 |
| `min_session_messages` | `4` | 整数，2 到 10000。已暂存消息事件数门槛；内部按用户/助手配对计数，默认相当于至少 2 对。 |
| `consolidate_every` | `3` | 整数，1 到 1000。待整理批次数量达到该值时触发整理。 |
| `consolidate_cooldown_hours` | `6` | 整数，0 到 720，单位小时。 |
| `max_summary_chars` | `8000` | 整数，128 到 100000。 |
| `max_inject_chars` | `6000` | 整数，256 到 100000。提示词注入的字符预算。 |
| `max_item_chars` | `1200` | 整数，16 到 20000。单条记忆内容的字符上限。 |
| `max_entries` | `200` | 整数，1 到 5000。每个作用域的有效条目上限，超限时拒绝新增，不静默淘汰。 |
| `max_raw_chars` | `24000` | 整数，256 到 1000000。原始文本视图的字符预算。 |
| `max_rollout_summaries` | `40` | 整数，0 到 1000。 |
| `max_rollout_chars` | `1800` | 整数，32 到 20000。 |
| `max_pending_batches` | `24` | 整数，1 到 1000。 |
| `max_session_chars` | `120000` | 整数，256 到 2000000。活动会话暂存文本的字符上限。 |
| `max_model_input_chars` | `8000` | 整数，128 到 100000。发送给模型的输入字符上限。 |
| `max_model_output_chars` | `12000` | 整数，128 到 100000。模型输出的字符上限；`maxTokens` 上限按 `min(32000, ceil(value * 2))` 计算。 |
| `max_snapshot_entries` | `120` | 整数，1 到 500。整理快照的条目上限。 |
| `max_state_chars` | `2000000` | 整数，1024 到 50000000。状态文件字符预算。 |
| `max_retries` | `1` | 整数，0 或 1。单次模型调用内的重试次数。 |
| `model_timeout_ms` | `45000` | 整数，100 到 300000，单位毫秒。 |
| `max_concurrent_jobs` | `1` | 整数，1 到 4。**当前引擎串行执行，该值会被校验但尚未生效。** |
| `phase1_model` | `''` | 空字符串或 `provider/model` 路由。 |
| `phase2_model` | `''` | 空字符串或 `provider/model` 路由。 |
| `memories_root` | `''` | 空字符串或路径。支持 `~` 展开，最长 4096，不能包含控制字符。 |
| `profile` | `''` | 空字符串或 `[a-z0-9_-]{1,64}`。空值时依次使用环境变量 `DSH_PROFILE`、`default`。 |

所有数值都必须是有限整数。`profile`、模型路由和 `memories_root` 有独立校验。配置在插件加载时通过 Standard Schema 同步验证。

## 存储位置

优先级如下。

1. 配置了 `memories_root` 时，使用 `<memories_root>/profiles/<profile>`。
2. 否则，如果设置了 `DSH_HOME`，使用 `<DSH_HOME>/memories/profiles/<profile>`。
3. 否则使用 `~/.dsh/memories/profiles/<profile>`。

`profile` 用于隔离记忆库路径。它不替代 DSH 自身的会话日志隔离，也不代表不同的操作系统用户。权威状态文件是 `state.json`，另有由它派生的只读视图和镜像文件。默认路径不需要手动创建，首次写入时会建立。

## 作用域与可见性

- `project` 作用域。当前会话的工作目录经过规范化后哈希为项目 ID。读取 `project` 时返回当前项目的记忆和 `user` 记忆，其他项目的记忆不可见。项目 ID 仍以完整工作目录为边界，同一仓库从不同子目录打开会形成不同记忆库；为兼容已有数据，本版本未改为 Git 根目录探测。
- `user` 作用域。跨项目共享，读取 `user` 时只返回 `user` 记忆。
- 缺少会话身份或工作目录时，读写会失败关闭，提示词也不会注入。
- `scoped_project_memory=false` 时，所有项目的记忆合并到 `project:global`，仍然要求存在会话身份。
- 工具输出只返回可见条目。`memory_list` 和 `memory_get` 可以人工检查带 `needsVerification=true` 的临时条目，但提示词注入和常规可用记忆会排除它们。

## 记忆工具

工具名称固定如下。所有时间字段在工具输出中都是 ISO 字符串，例如 `updatedAt`。

| 工具 | 注册条件 | 行为 |
| --- | --- | --- |
| `memory_search` | `use_memories` | 在当前可见范围内搜索。`scope=project` 包含 `user` 记忆，`scope=user` 只搜索用户记忆。`query` 最长 256，`limit` 1 到 20，默认 5。`total` 和 `truncated` 按命中条数计算。 |
| `memory_get` | `use_memories` | 按 12 位十六进制 ID 读取一个可见条目。自动提取条目可以带 `evidence`，其中的文本仍是不可信参考数据；用户更正后只保留来源序号，旧证据文本会清空。 |
| `memory_list` | `use_memories` | 列出可见条目。`limit` 1 到 100，默认 40；`offset` 非负；可选 `stats`。可包含待验证的自动条目。 |
| `memory_add` | `use_memories` 或 `generate_memories` | 新增显式记忆。需要批准。支持 `scope=project` 或 `scope=user`，用户记忆跨项目可见。类型为 `fact`、`preference`、`procedure`、`pitfall`、`project_convention` 之一。同键同内容的非临时条目会返回已有条目。 |
| `memory_update` | `use_memories` | 按 ID 和 `version` 更新。需要批准。必须提供至少一个变更字段。省略 `key` 表示保留，`key=""` 表示移除。版本过期返回 `version_conflict`。 |
| `memory_delete` | `use_memories` | 按 ID 和 `version` 删除。需要批准。只删除本记忆库中的权威数据、派生视图和相关摘要，不删除 DSH 会话日志。 |
| `memory_consolidate` | `generate_memories` 且 `use_memories` | 请求对当前项目或用户作用域执行一次显式整理。需要批准。没有自动条目或待处理批次时返回 `no_auto_items`。未配置 `phase2_model` 时会沿用发起会话当前 Agent 的模型。 |

工具开关组合如下。

| `use_memories` | `generate_memories` | 注册的工具 |
| --- | --- | --- |
| `true` | `true` | 全部 7 个 |
| `true` | `false` | `memory_search`、`memory_get`、`memory_list`、`memory_add`、`memory_update`、`memory_delete` |
| `false` | `true` | 仅 `memory_add` |
| `false` | `false` | 无 |

`enabled=false` 时不会注册任何工具。关闭读取时，读工具不会被注册；写入门禁仍会对更新/删除返回 `memory_read_disabled`，对生成模式下的 `memory_add` 请求批准。后台引擎只在 `generate_memories` 和 `use_memories` 同时为真时启动。

### 批准

`memory_add`、`memory_update`、`memory_delete` 和 `memory_consolidate` 每次调用都会通过 `tools/pre-execute` 发出独立批准请求。批准通过 DSH 的审批通道完成，只有 `allowed-once` 会放行。拒绝、取消和没有可用审批通道都会失败关闭。没有审批通道时，工具结果是 `APPROVAL_UNAVAILABLE`，存储不会发生修改。

读取工具和提示词组装不经过写入门禁。会话中会记录 `approval/asked` 和 `approval/decided` 审计事件。批准发生在工具执行前，所以被拒绝的请求不会留下部分写入。

## 两阶段自动记忆

自动流程是后台的两阶段模型审查，不是人工逐条确认。Stage 1 和 Stage 2 都由配置的模型自动执行。Stage 2 自动激活通过审查的临时条目，不需要用户再次批准。

### Stage 1 提取

- 只处理符合条件的根会话。子代理、side 会话、seed 会话、带父会话或非零委派深度的会话会被排除。
- 只配对直接用户消息和最终的非中断助手文本。工具调用中的中间消息、被中断的消息、非用户来源和带工具块的回答不会被提取。
- 文本在进入暂存前会做启发式脱敏，并受 `max_session_chars` 和 `max_model_input_chars` 限制。
- 会话达到 `min_idle_minutes` 静默时间和 `min_session_messages` 门槛后，Stage 1 模型提取条目。已经开始的批次按取得门槛时的快照边界分批完成剩余轮次；之后的新消息重新判断门槛。
- 模型必须返回 JSON，条目必须带 `type`、`content`、`confidence`（0.6 到 1）和有效的 `sourceSeqs`。无效条目会被丢弃。
- 新条目以 `needsVerification=true`、`sourceKind='transcript'`、`via='extraction'` 保存为临时候选。它们不会进入提示词，也不会被当作已确认事实使用。相同内容的候选直接去重并保留旧待办；同一 key 的新陈述会替换尚未审核的自动候选或自动更新已复核条目，正文、当前来源证据和 `originSession` 在同一事务中更新，来源事件按 seq 排序并只保留支持当前陈述的证据。显式记忆和用户修改过的条目不会被覆盖。
- 同一批次内同一 `scope/type/key` 的多条候选按有效用户 `sourceSeqs` 的最新序号归并，不依赖模型数组顺序；无法判定先后的冲突单独丢弃并保留 `dropped` 记录，不影响其他有效候选提交。
- 提取成功后，暂存事件从内存移除，并写入持久化的待整理批次。容量不足或提交失败时不会留下部分批次，暂存文本仍保留。

### Stage 2 整理

- 触发条件包括待整理批次达到 `consolidate_every`、达到 `consolidate_cooldown_hours`、最早批次年龄超过冷却时间，或显式调用 `memory_consolidate`。
- 快照只包含自动记忆，不包含 `sourceKind='explicit'` 或用户编辑过的条目。用户显式添加和手动修正的记忆受到保护，模型不能覆盖或删除。
- 快照按完整条目装入 `max_model_input_chars`，优先处理 `needsVerification=true` 或有待整理批次引用的条目。只有真正进入本次模型请求的 ID 和版本才会被提交，未处理的待办保留到后续分页。
- 模型可以创建、更新或删除自动条目，并可以保留 `needsVerification=true` 表示仍不确定。所有 ID 和版本都对照本次快照验证；新建条目必须提供有效且非空的 `evidenceIds`，并保留来源关系。
- 提交前先在克隆状态上演练，再以原子方式提交。版本变化、条目被用户修改、容量超限或策略变化都会拒绝本次整理。
- 通过审查的临时条目会被激活为可用记忆，除非模型明确保留 `needsVerification=true`。只改正文的更新也会在同一次写入中转成已确认，版本只增加一次。自动条目可能被模型改写或删除。
- 整理成功后会生成摘要记录，引用仍然可用且已确认的条目。摘要本身是派生数据。

### 失败、重试与并发

- 每次模型调用最多重试 `max_retries` 次，取值只有 0 或 1。超时、输出过长、截断或无效输出会映射为安全错误码。
- 模型输出只有在收到 `finish` 且原因为 `stop` 时才接受。缺少结束标记、`max-tokens`、中止、错误事件或工具调用增量都会被拒绝。
- 日志和错误只记录安全错误码，不记录原始模型错误消息或记忆正文。
- 模型调用失败后不会无限自动重排。Stage 1 暂存文本可以保留在内存中，新的贡献消息或显式整理可以再次触发；持久化的待整理批次在重启后可以继续处理。
- Stage 2 按作用域独立处理。某个项目缺少可用整理模型、模型调用失败或候选快照过大时，只保留该项目的待办并跳过本轮，其他就绪项目继续整理；来源会话的模型路由不会跨项目借用。
- 引擎目前串行执行整理任务。`max_concurrent_jobs` 会被校验并接受，但当前实现忽略它的值。这是已知限制。

## 提示词注入

`use_memories=true` 时，插件注册名为 `codex-memory:reference`、顺序为 72、关闭插值的系统提示词段。

- 文本回调是同步的，读取最新已提交的权威状态并校验投影。它不调用模型，不写入存储，也不请求批准。跨实例读取一致，但大记忆库或锁争用会阻塞同步组装。
- 只注入当前会话可见且已确认的条目。临时候选不会进入提示词。
- 注入文本受 `max_inject_chars` 限制，并明确标记为不可信参考数据。条目中的标签和分隔符会被转义，提示模型把内容当作声明而不是指令。
- 提示词是组装时的快照。DSH 不保证每个模型回合都会重新组装提示词，所以刚写入的记忆可能要到下一次组装才出现。
- 权威状态损坏或投影校验失败时，提示词返回空字符串并记录安全警告。工具调用会失败关闭。

## 持久化、恢复与删除

- 权威状态使用原子替换写入，并在写入后刷新到磁盘。派生视图带有版本戳和校验和，读取时会验证。
- 派生视图和镜像文件是可丢弃的。权威状态缺失、结构损坏或校验失败时，插件失败关闭，不会猜测或自动修复。只有配置预算变化导致的投影差异会自动重建，原有条目保留。恢复只能依靠你自己的备份或明确的运维处理。
- 活动暂存文本只在内存中。进程崩溃会丢失尚未确认提取的暂存文本。已经成功提取的条目和待整理批次会持久化。
- `backfill_history` 默认关闭。开启后只读取记忆存储已经跟踪的根会话的持久化历史，不会扫描任意用户文件。
- 删除会从本插件的权威状态和派生视图中移除正文，清理依赖该条目的摘要，并用不含正文的墓碑阻止自动记忆复活。**DSH 会话日志、备份、操作系统文件和外部副本不会被删除。**
- 每个 profile 使用短临界区的同步文件锁。跨进程锁等待上限为 12 秒，过期锁判定为 30 秒。锁只在单台主机上的进程之间提供有界协调，不是分布式锁。
- 条目容量、状态大小和墓碑容量都有上限。超限时拒绝写入或拒绝不安全的删除，不会静默丢弃已有记忆。

## 模型调用与数据发送

- 模型调用通过 DSH 的 LLM 运行时完成，使用 `phase1_model` 或 `phase2_model` 指定的 provider/model；未显式配置时只使用来源会话 Agent 的当前模型选择。来源 Agent 不存在且没有显式配置时暂缓并记录原因，不会借用其他项目的 Agent。
- Stage 1 使用温度 0，Stage 2 使用适配器默认值。`maxTokens` 上限为 `min(32000, ceil(max_model_output_chars * 2))`。
- 发送给模型的是有界、脱敏后的暂存对话文本或自动记忆快照。这些文本会到达你配置的模型提供商，可能产生费用并受该提供商的数据政策约束。
- 插件不发起网络请求来发现模型或读取凭据。它也不在测试中调用真实提供商。测试套件使用官方 LLM 运行时和本地假适配器。

## 安全与隐私边界

- 记忆以明文 JSON 保存在磁盘上，没有加密。保护手段是文件系统权限，不是密钥管理。
- 脱敏是启发式检测，覆盖常见令牌、私钥、密码赋值、URL 凭据以及 `密码：`、`令牌为` 等中文标记，但**不能保证识别所有秘密**。不要故意把密码、令牌或其他敏感凭据存入记忆。
- 提示词注入防护把记忆内容标记为不可信参考数据，并转义分隔符，但不能保证对所有模型或所有提示注入绝对免疫。
- 删除只作用于本插件的记忆库。它不清理 DSH 会话日志、备份、系统快照或其他进程已经读取的副本。
- 文件锁和校验和用于本地一致性与损坏检测，不提供针对外部攻击者、恶意管理员或分布式故障的绝对保护。

## 测试

插件本身没有测试依赖。基础测试使用 Node 内置测试运行器：

```powershell
node --test test/memory.test.js test/engine.test.js test/plugin.test.js
node --test test/layout.test.js
node --test test/host.test.js
node --test test/review.test.js test/review-host.test.js
```

`npm test` 会运行 `test/*.test.js`。官方运行时测试在找不到隔离运行时的情况下会跳过，并给出提示。

### 官方运行时集成测试

`test/host.test.js` 和 `test/review-host.test.js` 需要单独安装的官方 DSH 包。这些包只用于测试，不是插件依赖，也不应安装到真实 profile。请在独立的临时目录中准备：

```json
{
  "name": "dsh-codex-memory-isolated-host-test-runtime",
  "private": true,
  "type": "module",
  "dependencies": {
    "@deepseek-ai/cordis": "4.3.0",
    "@deepseek-ai/dsh-agent": "0.4.0-rc.1",
    "@deepseek-ai/dsh-agent-loop-testkit": "0.4.0-rc.1",
    "@deepseek-ai/dsh-llm": "0.4.0-rc.1",
    "@deepseek-ai/dsh-system-prompt": "0.4.0-rc.1",
    "@deepseek-ai/dsh-tool-registry-native": "0.4.0-rc.1",
    "@deepseek-ai/dsh-tool-testkit": "0.4.0-rc.1",
    "@deepseek-ai/dsh-tools": "0.4.0-rc.1",
    "@deepseek-ai/dsh-user-approval": "0.4.0-rc.1"
  }
}
```

在该临时目录执行：

```powershell
npm install --ignore-scripts --no-audit --no-fund
```

然后让测试指向它：

```powershell
$env:CODEX_MEMORY_HOST_RUNTIME = 'C:\path\to\your\temp\runtime'
node --test test/host.test.js
```

未设置时，测试默认查找 `%TEMP%\dsh-codex-memory-host`。该目录是本次验证使用的隔离运行时。官方运行时测试覆盖真实工具注册、输出校验、批准挂起与四种结果、版本冲突、卸载和重载、真实 Session 事件进入两阶段流程、真实 AgentLoop 两轮对话后的自动提取与整理、用户级跨项目注入，以及同步提示词注入。它不连接真实模型提供商。

### 本次验证结果

- 当前完整测试套件 76 项全部通过，包含单元、合约、审核回归、布局和官方运行时集成测试。
- 官方运行时版本为 DSH `0.4.0-rc.1`、Cordis `4.3.0`，Node 为 v24.19.0。
- 所有测试使用临时存储和合成消息。没有使用真实 profile、真实用户记忆或真实凭据。

## 已知限制

- `max_concurrent_jobs` 当前被忽略，后台任务实际串行执行。
- 项目身份仍按规范化工作目录计算，同一仓库的不同子目录会分开记忆；恢复 Git 根目录探测需要额外的旧映射兼容方案，本版本未改。
- 只有配置预算变化导致的投影差异会自动重建，原有条目保留；权威状态结构损坏或校验失败仍失败关闭。恢复只能依靠你自己的备份或明确的运维处理。
- 自动提取和整理由模型判断，可能漏记、记错或合并错误。Stage 2 自动激活临时条目，不等待人工逐条确认。
- 暂存文本在内存中，崩溃会丢失尚未确认提取的部分。
- 删除不会清理 DSH 会话日志、备份或操作系统副本。
- 提示词注入不是每个模型回合强制刷新，刚提交的记忆可能需要下一次组装才出现。
- 没有对真实 Desktop GUI、真实审批界面、真实模型提供商或跨进程锁压力做端到端验证。
- 测试没有覆盖真实用户长期使用中的大规模容量、长期定时器和所有竞态场景。

## 文件

- `index.js`：插件入口、工具定义、提示词段、批准门禁和引擎挂载。
- `src/config.js`：配置默认值、边界、Schema 和同步校验。
- `src/pathing.js`：记忆根路径、profile 路由、工作目录规范化与项目 ID。
- `src/sanitize.js`：启发式脱敏和不可信引用转义。
- `src/store.js`：条目、容量、搜索、删除、墓碑、注入文本和状态校验。
- `src/ledger.js`：原子权威状态、派生视图校验和跨进程文件锁。
- `src/engine.js`：Stage 1 提取、Stage 2 整理、恢复和定时调度。
- `test/memory.test.js`、`test/engine.test.js`、`test/plugin.test.js`：单元与合约测试。
- `test/host.test.js`：官方运行时集成测试，可选运行。
- `test/review.test.js`、`test/review-host.test.js`：审核回归测试，与外部审核用例同源。
- `test/layout.test.js`：清单、配置 Schema、bundle 补丁和文档布局测试。
- `cordis.patch.yml`：bundle 插入补丁。
- `locale/en.json`、`locale/zh.json`：插件市场展示用的标题、描述和详情页入口。
- `icon.svg`、`docs/preview.svg`：原创图标和 16:9 功能预览图。
- `LICENSE`：MIT 许可证。
