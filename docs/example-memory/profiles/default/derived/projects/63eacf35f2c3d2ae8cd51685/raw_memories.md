<!-- raw_memories v1 -->
<memory-entry scope="project:63eacf35f2c3d2ae8cd51685" id="8ec778bc48d6" type="project_convention" version="1">
测试入口统一使用 node --test test/*.test.js；不引入运行时依赖。
</memory-entry>

<memory-entry scope="project:63eacf35f2c3d2ae8cd51685" id="5e16f0e55b09" type="procedure" version="1">
DSH 插件修改后先跑插件内部测试，再用官方 AgentLoop 验证真实工具调用，最后执行三插件联合回归。
</memory-entry>

<memory-entry scope="project:63eacf35f2c3d2ae8cd51685" id="eb18e3308dd1" type="pitfall" version="1">
仅通过 mock 测试不能证明插件在实际 DSH 运行时可用；必须用官方 AgentLoop 验证工具注册与调用。
</memory-entry>

<!-- memory-derivation-stamp {"epoch":"00000000-0000-4000-8000-000000000001","revision":1,"hash":"76f1c76c50e7e66ad724e7c5fc3c3c542abdea9e68cb106c14c759d9aff1154f"} -->
