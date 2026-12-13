# Code Team

面向 **Antigravity** 原生设计的多 Agent 工程协作插件，内置硬闸门、工作区隔离与可视化看板。默认仅内置 **Gemini 4 配额池**，所有角色的模型与额外自定义配额池统一通过 **Code Team 看板 UI** 配置。

## 默认角色编排（Gemini 4 池）

| 角色 | 默认配额池 | 默认模型 | 职责 |
| :--- | :--- | :--- | :--- |
| **主会话** | `gemini_pro` | `gemini-4-hydrogen-medium` | 只调度、转发、汇报 |
| **Overmind** | `gemini_pro` | `gemini-4-neon-high` | 任务分级、规划与 brief 落盘 |
| **Coder** | `gemini_pro` | `gemini-4-neon-high` | 跨端契约定锚与疑难攻坚 |
| **Worker** | `gemini_pro` | `gemini-4-hydrogen-medium` | 白名单内高速并发实现 |
| **Explore** | `gemini_pro` | `gemini-4-hydrogen-low` | 20 步内只读侦察 |
| **Verify** | `gemini_pro` | `gemini-4-neon-medium` | 独立只读交叉验收（只验一次） |

> 如需修改任意角色的模型，或新增其他配额池与模型列表，请打开 **Code Team 看板 → 模型与池配置** 保存（落盘于 `$PLUGIN_DATA/team-config.json`，不污染仓库 `config/team.json`）。

## 常用只读 / 校验 CLI 命令

```bash
PLUGIN="/Users/biranzhong/Projects/Yu.Projects/code-team/adapters/code-team-agy"

# 1. 查看当前生效的角色模型与配额池配置（只读）
"$PLUGIN/scripts/run-node.sh" "$PLUGIN/scripts/team-config.mjs" show

# 2. 发布并签名 Overmind Brief（校验编译闸 + 文件归属互斥 + sha256）
"$PLUGIN/scripts/run-node.sh" "$PLUGIN/scripts/brief-publish.mjs" \
  --brief ./pkg-a.md --plan p1 --pkg pkg-a --skills rust-hardware-protocol,context7-mcp

# 3. 校验 brief 并准备独立 worktree 与派工路由
"$PLUGIN/scripts/run-node.sh" "$PLUGIN/scripts/worker-dispatch.mjs" \
  --role worker --plan p1 --pkg pkg-a \
  --repo /path/to/repo --brief ~/.gemini/antigravity/plugin-data/code-team-agy/briefs/p1/pkg-a.md \
  --worktree --dry-run

# 4. 查看用量统计与硬闸门健康自检
"$PLUGIN/scripts/run-node.sh" "$PLUGIN/scripts/record-event.mjs" summary
"$PLUGIN/scripts/run-node.sh" "$PLUGIN/scripts/lessons.mjs" check
```
