<!-- memory_summary v1 -->
# Memory summary
User preferences:
- 默认使用中文交流，并直接给出可执行结果。
- 用户使用 Windows 与 PowerShell，项目位于 C:/Users/demo/projects/dsh。
Project:
- 测试入口统一使用 node --test test/*.test.js；不引入运行时依赖。
- DSH 插件修改后先跑插件内部测试，再用官方 AgentLoop 验证真实工具调用，最后执行三插件联合回归。
- 仅通过 mock 测试不能证明插件在实际 DSH 运行时可用；必须用官方 AgentLoop 验证工具注册与调用。
Experience index:
- 验证 DSH 插件运行时兼容性 3: agentloop, dsh, plugin-testing, runtime-verification — 从 3 个已成功任务提炼的可复用流程。 [33dc386cb0d3]
- 验证 DSH 插件运行时兼容性 1: dsh, plugin-testing, agentloop, runtime-verification, regression — DSH 插件修改后先跑插件内部测试，再用官方 AgentLoop 验证真实工具调用，最后执行三插件联合回归。 · 仅通过 mock 测试不能证明插件在实际 DSH 运行时可用；必须用官方 AgentLoop 验证工具注… [f05b877b27fd]
- environment: environment — 用户使用 Windows 与 PowerShell，项目位于 C:/Users/demo/projects/dsh。 [04d3fc636753]
- communication: communication — 默认使用中文交流，并直接给出可执行结果。 [84bd2fe87767]
Use memory_search and memory_get for relevant details.

<!-- memory-derivation-stamp {"epoch":"00000000-0000-4000-8000-000000000001","revision":1,"hash":"76f1c76c50e7e66ad724e7c5fc3c3c542abdea9e68cb106c14c759d9aff1154f"} -->
