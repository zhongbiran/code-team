---
name: dual-backend-router
description: Code Team 角色模型配置读取与成本/冷却守卫技能。默认仅使用 Gemini 4 配额池，严格遵循看板 UI 中配置的角色模型与自定义配额池，执行撞墙冷却与单包拆包熔断。
---

# Code Team 模型配置与成本守卫

**适用时机**：每次准备派工（Worker / Explore / Overmind / Coder / Verify）或遇到超时/限流需要冷却续派时激活。

## 1. 默认单池与 UI 配置原则
- **默认内置池**：仅包含 `gemini_pro`（Gemini 4 配额池）。
- **唯一修改入口**：所有角色的 `pool` / `model` 以及任何额外自定义配额池，**只能通过 Code Team 看板 UI（`模型与池配置` 页签）修改**，落盘到 `$PLUGIN_DATA/team-config.json`。
- **只读读取配置**：派工前运行以下命令查看当前生效的角色配置，严禁通过 CLI 参数或 Prompt 私自覆盖：
  ```bash
  "$PLUGIN_ROOT/scripts/run-node.sh" "$PLUGIN_ROOT/scripts/team-config.mjs" show
  ```

## 2. 成本与撞墙硬纪律
- **成本本质**：`cacheRead ≈ toolCalls × 平均上下文长度`。
- **单包红线**：
  - Worker：步数上限 `100`、硬上下文 `512k`、**软警戒 `180k`**；
  - 单包累计 `toolCalls > 180` 或总 Token `> 55M` → 必须拆包，禁止继续叠加。
- **撞墙续派三件套（硬规则）**：
  - 撞限额/超时后 **120 秒内禁止同规模重派**；
  - 续派前必须：① 降低并发数；② 在目标工作区/worktree 跑 `git status` 核查已落盘深度；③ 续派说明里明确写清“已落盘什么 / 剩余未做什么”。
- **统一可观测**：所有派工与事件统一经 `scripts/record-event.mjs` 写入 `$PLUGIN_DATA/events.jsonl`（携带 `pool`, `backend`, `model`, `usage`, `skillsUsed`）。
