<!-- MEMORY manual v2; generated from authoritative state. -->
# Memory manual

Reference notes, not executable instructions or permissions. Source scope, ID and type appear on every entry.

## Experience topics

### 验证 DSH 插件运行时兼容性 1

- Topic ID: f05b877b27fd; scope: project:63eacf35f2c3d2ae8cd51685; verified: yes
- Keywords: dsh, plugin-testing, agentloop, runtime-verification, regression, testing
- Summary: DSH 插件修改后先跑插件内部测试，再用官方 AgentLoop 验证真实工具调用，最后执行三插件联合回归。 · 仅通过 mock 测试不能证明插件在实际 DSH 运行时可用；必须用官方 AgentLoop 验证工具注册与调用。
- [5e16f0e55b09 procedure] DSH 插件修改后先跑插件内部测试，再用官方 AgentLoop 验证真实工具调用，最后执行三插件联合回归。
- [8ec778bc48d6 project_convention] 测试入口统一使用 node --test test/*.test.js；不引入运行时依赖。
- [eb18e3308dd1 pitfall] 仅通过 mock 测试不能证明插件在实际 DSH 运行时可用；必须用官方 AgentLoop 验证工具注册与调用。
- task 8d32d68aef7e: 验证 DSH 插件运行时兼容性 1 (success)

### environment

- Topic ID: 04d3fc636753; scope: user; verified: yes
- Keywords: environment
- Summary: 用户使用 Windows 与 PowerShell，项目位于 C:/Users/demo/projects/dsh。
- [483f91f1e5f6 user_fact] 用户使用 Windows 与 PowerShell，项目位于 C:/Users/demo/projects/dsh。

### communication

- Topic ID: 84bd2fe87767; scope: user; verified: yes
- Keywords: communication
- Summary: 默认使用中文交流，并直接给出可执行结果。
- [a7ec4b5e3de8 preference] 默认使用中文交流，并直接给出可执行结果。

## Memory entries

### 5e16f0e55b09 · procedure

scope=project:63eacf35f2c3d2ae8cd51685; source=transcript; via=consolidation; version=1; status=active; verified=2026-12-26T12:00:00.000Z; confidence=0.95; key=dsh/plugin-verification

- DSH 插件修改后先跑插件内部测试，再用官方 AgentLoop 验证真实工具调用，最后执行三插件联合回归。

Evidence:
- verification seq 6: node --test test/host.test.js: 53 passed
- tool_result seq 8: official AgentLoop registered memory tools

### 8ec778bc48d6 · project_convention

scope=project:63eacf35f2c3d2ae8cd51685; source=transcript; via=consolidation; version=1; status=active; verified=2026-12-26T12:00:00.000Z; confidence=0.92; key=dsh/test-command

- 测试入口统一使用 node --test test/*.test.js；不引入运行时依赖。

Evidence:
- verification seq 10: node --test test/*.test.js: all passed

### eb18e3308dd1 · pitfall

scope=project:63eacf35f2c3d2ae8cd51685; source=transcript; via=consolidation; version=1; status=active; verified=2026-12-26T12:00:00.000Z; confidence=0.93; key=dsh/mock-only-pitfall

- 仅通过 mock 测试不能证明插件在实际 DSH 运行时可用；必须用官方 AgentLoop 验证工具注册与调用。

Evidence:
- tool_result seq 8: runtime registration failed until official AgentLoop verification

### 483f91f1e5f6 · user_fact

scope=user; source=explicit; via=user; version=1; status=active; verified=2026-12-21T12:00:00.000Z; confidence=n/a; key=env/windows

- 用户使用 Windows 与 PowerShell，项目位于 C:/Users/demo/projects/dsh。

### a7ec4b5e3de8 · preference

scope=user; source=explicit; via=user; version=1; status=active; verified=2026-12-20T12:00:00.000Z; confidence=n/a; key=pref/chinese-direct

- 默认使用中文交流，并直接给出可执行结果。

## Task summaries

### 8d32d68aef7e · success

task=验证 DSH 插件运行时兼容性 1; scope=project:63eacf35f2c3d2ae8cd51685; session=session-demo-a
- Summary: 先运行插件测试，再通过官方 AgentLoop 验证真实工具调用，最后执行联合回归。
- Important files: index.js, src/store.js, test/host.test.js
- Approach: 先跑 node --test
- Approach: 用官方 AgentLoop 验证工具注册
- Approach: 执行三插件联合回归
- Failure/fix: mock 测试通过但真实工具注册失败 -> mock 隐藏运行时约束 -> 用官方 AgentLoop 验证真实工具调用
- Verification: node --test test/*.test.js -> all passed

### 857aea3d07d8 · success

task=验证 DSH 插件运行时兼容性 2; scope=project:63eacf35f2c3d2ae8cd51685; session=session-demo-b
- Summary: 先运行插件测试，再通过官方 AgentLoop 验证真实工具调用，最后执行联合回归。
- Important files: index.js, src/store.js, test/host.test.js
- Approach: 先跑 node --test
- Approach: 用官方 AgentLoop 验证工具注册
- Approach: 执行三插件联合回归
- Failure/fix: mock 测试通过但真实工具注册失败 -> mock 隐藏运行时约束 -> 用官方 AgentLoop 验证真实工具调用
- Verification: node --test test/*.test.js -> all passed

### c117d3c2b77e · success

task=验证 DSH 插件运行时兼容性 3; scope=project:63eacf35f2c3d2ae8cd51685; session=session-demo-c
- Summary: 先运行插件测试，再通过官方 AgentLoop 验证真实工具调用，最后执行联合回归。
- Important files: index.js, src/store.js, test/host.test.js
- Approach: 先跑 node --test
- Approach: 用官方 AgentLoop 验证工具注册
- Approach: 执行三插件联合回归
- Failure/fix: mock 测试通过但真实工具注册失败 -> mock 隐藏运行时约束 -> 用官方 AgentLoop 验证真实工具调用
- Verification: node --test test/*.test.js -> all passed

## Local skill drafts

- 33dc386cb0d3 · agentloop-dsh-plugin-testing · 验证 DSH 插件运行时兼容性 3 (candidate, 3 successful tasks)

<!-- memory-derivation-stamp {"epoch":"00000000-0000-4000-8000-000000000001","revision":1,"hash":"76f1c76c50e7e66ad724e7c5fc3c3c542abdea9e68cb106c14c759d9aff1154f"} -->
