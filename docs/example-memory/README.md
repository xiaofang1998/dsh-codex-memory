# 示例记忆目录

这是由 `dsh-codex-memory` v0.2.0 实际生成的合成示例，使用 `memories_root` 指向 `docs/example-memory`、profile 为 `default`。

- `profiles/default/state.json`：唯一权威状态，包含用户偏好、项目约定、自动经验、3 个成功任务、主题、技能候选和使用字段。
- `profiles/default/user/`：跨项目用户视图。
- `profiles/default/projects/<projectId>/`：项目经验手册、精简入口、原始条目、任务总结和技能草稿。
- `profiles/default/derived/`：v0.1 兼容的校验缓存；与根目录视图共享 authority stamp。
- `profiles/default/view-manifest.json`：根目录派生视图的版本戳与内容摘要。

示例中的 `epoch` / `secret`、路径、项目和任务均为合成数据，不包含真实用户信息，不可用于生产。不要手动编辑派生视图；权威修改应通过 `memory_*` 工具或扩展的 Store API 完成。