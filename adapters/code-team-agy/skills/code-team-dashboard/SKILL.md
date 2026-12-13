---
name: code-team-dashboard
description: 打开并查看 Code Team 看板（角色模型与自定义配额池配置、调用统计、成功率、Token 消耗、硬闸门拦截热点、Skill 激活频次与问题台账）。当用户要求修改 Code Team 角色模型、配置配额池、查看使用情况或打开 Code Team WebUI 时触发。
---

# Code Team 看板（Sidecar UI）

本 Skill 用于快速拉起 **Code Team** 的原生 Antigravity 侧边栏可视化看板（包含「监控看板」与「模型与池配置」两个页签）。

## 执行步骤

1. **直接提供一键打开侧边栏的胶囊链接**（不要重复询问或绕路）：

   [Code Team 看板](sidecar://code-team/telemetry_board/)

2. **如用户同时需要文字诊断摘要或查看当前生效模型配置**，可运行只读脚本（不修改任何状态）：
   ```bash
   /Users/biranzhong/Projects/Yu.Projects/code-team/adapters/code-team-agy/scripts/run-node.sh \
     /Users/biranzhong/Projects/Yu.Projects/code-team/adapters/code-team-agy/scripts/telemetry-report.mjs 30
   ```
   ```bash
   /Users/biranzhong/Projects/Yu.Projects/code-team/adapters/code-team-agy/scripts/run-node.sh \
     /Users/biranzhong/Projects/Yu.Projects/code-team/adapters/code-team-agy/scripts/team-config.mjs show
   ```
   基于真实输出提炼：当前角色模型绑定、失败率、高频 `gateBlocks` 拦截原因、`readyToPromote` 教训条目及优化建议。
