---
name: agentloop-dsh-plugin-testing
description: 当任务与“验证 DSH 插件运行时兼容性 3”相似时使用；先核对适用范围和验证标准。
---

# 验证 DSH 插件运行时兼容性 3

## 适用条件
适用于本项目内与 agentloop、dsh、plugin-testing、runtime-verification 相关的任务。

## 前置检查
- 核对当前项目、运行时版本与工具可用性。
- 确认来源任务与本任务的环境、权限和验收标准相近。

## 操作步骤
- 先跑 node --test
- 用官方 AgentLoop 验证工具注册
- 执行三插件联合回归
- 仅 mock 测试不能证明实际运行时可用

## 常见问题及解决方案
- mock 测试通过但真实工具注册失败 -> mock 隐藏运行时约束 -> 用官方 AgentLoop 验证真实工具调用

## 验证标准
- node --test test/*.test.js -> all passed

## 相关来源
- task 8d32d68aef7e: 验证 DSH 插件运行时兼容性 1
- task 857aea3d07d8: 验证 DSH 插件运行时兼容性 2
- task c117d3c2b77e: 验证 DSH 插件运行时兼容性 3

<!-- 本地经验技能草稿；默认未发布到 DSH 原生技能目录。 -->

<!-- memory-derivation-stamp {"epoch":"00000000-0000-4000-8000-000000000001","revision":1,"hash":"76f1c76c50e7e66ad724e7c5fc3c3c542abdea9e68cb106c14c759d9aff1154f"} -->
