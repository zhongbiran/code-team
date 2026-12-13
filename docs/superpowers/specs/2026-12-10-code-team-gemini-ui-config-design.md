# Code Team 重构设计（纯 Gemini 默认池 + UI 模型与池配置）

## 1. 背景与目标

将现有 `adapters/code-team-agy` 插件重构为简洁、单一事实源的 **Code Team**：
1. **统一命名**：插件品牌名由 `Code Team (Antigravity)` 更名为 `Code Team`（`plugin.json` 中 `name: "code-team"`、`displayName: "Code Team"`）；保留物理目录 `adapters/code-team-agy` 以免 Antigravity 插件挂载脱钩；主控 Skill 更名为 `code-team-workflow` 以避免与全局 `~/.agents/skills/code-team` 重名冲突。
2. **默认仅 Gemini 池**：默认配置、Agent 定义、规则与 Skill 全部收口为单 **Gemini 池**（`gemini_pro`），移除默认的 Claude 池与 MiniMax `mcode exec` 自动三池路由。
3. **仅 UI 修改角色模型与自定义池**：所有角色的 `model` 与配额池只能通过 Sidecar 看板 UI 修改，支持在 UI 中：
   - 调整各角色的 `pool` + `model`；
   - 手动新增/编辑/删除其他自定义配额池及其模型列表；
   - 一键恢复默认纯 Gemini 配置。

## 2. 非目标

- 不移动或重命名物理插件目录 `adapters/code-team-agy`。
- 不再维护 `mcode exec` 自动限流切池或 CLI `--backend` 覆盖参数。
- 不修改现有四道硬闸门（编译闸、文件归属互斥、步数/用量守卫、生产/硬件隔离红线）的核心拦截语义。

## 3. 架构方案对比与选型

- **方案 1（已选）：默认模板 + 用户覆盖层**
  - `config/team.json` 仅存纯 Gemini 池默认模板，保持 git 仓库干净。
  - UI 通过 Sidecar API 读写 `$PLUGIN_DATA/team-config.json` 用户覆盖层，`loadTeamConfig()` 启动时自动合并默认模板与覆盖层。
  - 优点：不污染 git、升级不丢本地配置、天然支持一键重置。
- **方案 2（未选）：UI 直接改写插件目录内 `config/team.json`**
  - 每次 UI 调模型都会弄脏 git 工作区，且在只读安装目录不可写。

## 4. 核心设计

### 4.1 配置结构与覆盖层（`config/team.json` + `scripts/team-config.mjs`）
- **默认模板 `config/team.json`**：
  - `pools` 仅包含 `gemini_pro`（`Gemini 4 配额池`），含默认模型：`gemini-4-carbon-high`、`gemini-4-carbon-medium`、`gemini-4-neon-high`、`gemini-4-neon-medium`、`gemini-4-hydrogen-high`、`gemini-4-hydrogen-medium`、`gemini-4-hydrogen-low`。
  - `roles` 默认全部绑定 `gemini_pro`：
    - `coordinator`: `gemini-4-hydrogen-medium`
    - `overmind`: `gemini-4-neon-high`
    - `coder`: `gemini-4-neon-high`
    - `worker`: `gemini-4-hydrogen-medium`
    - `explore`: `gemini-4-hydrogen-low`
    - `verify`: `gemini-4-neon-medium`
  - 移除 `primary/fallback/escalation` 多池嵌套与 `minimax_sub`/`claude_pro` 定义，改为简洁的 `{ pool, model }`（必要时保留 `subagentTier` / `skills` / `label` / `kind`）。
- **用户覆盖层 `$PLUGIN_DATA/team-config.json`**：
  - 存储用户在 UI 中修改后的 `{ pools, roles }`（可选自定义池和角色绑定）。
  - `data-paths.mjs` 的 `loadTeamConfig()` 合并默认模板与用户覆盖层，并校验角色所选 `pool` 与 `model` 存在。
  - 提供只读查询脚本 `scripts/team-config.mjs`（支持 `show` 输出当前生效配置，不提供 CLI 修改模型入口，确保仅通过 UI 修改配置）。

### 4.2 Sidecar UI 与 API（`sidecars/telemetry_board/`）
- **修复 UI 无数据根因**：
  - 根因：`dispatch-hook.mjs` 等脚本未注入 `PLUGIN_DATA`，真实事件（68 条 `events.jsonl` 与 4 个 `briefs/` 目录）都落在 `~/.gemini/antigravity/plugin-data/code-team-agy`；但 Sidecar 启动时 Antigravity 注入了空的 `PLUGIN_DATA`，`main.mjs` 虽然把 `CODE_TEAM_AGY_DATA_DIR` 设为回退目录，`data-paths.mjs` 的 `resolvePluginDataDir()` 却优先返回 `PLUGIN_DATA`，导致回退完全失效、UI 读到空目录。
  - 修复：`resolvePluginDataDir()` 改为优先读取 `CODE_TEAM_DATA_DIR` / `CODE_TEAM_AGY_DATA_DIR`，再读取 `PLUGIN_DATA`，最后回退到 `~/.gemini/antigravity/plugin-data/code-team-agy`；`main.mjs` 在所有 API 路由前统一调用 `ensureDataDir()`，确保看板监控数据与 UI 写入的 `team-config.json` 与 Hook/CLI 共用同一目录；前端统一使用 `window.sidecar?.fetch || fetch` 以确保 iframe 内 `GET`/`POST` 鉴权正常。
- **后端 API（`main.mjs`）**：
  - `GET /api/telemetry`：保留现有监控统计（移除 MiniMax 冷却专属文案，改为通用状态）。
  - `GET /api/config`：返回 `{ defaultConfig, activeConfig, hasOverride, configPath }`。
  - `POST /api/config`：校验并保存用户编辑的 `{ pools, roles }` 到 `$PLUGIN_DATA/team-config.json`（禁止删除默认 `gemini_pro` 池，校验每个角色指向有效池与模型）。
  - `POST /api/config/reset`：删除用户覆盖层文件，恢复默认纯 Gemini 配置。
- **前端界面（`index.html`）**：
  - 标题与文案统一为 **Code Team 看板**。
  - 新增顶部视图切换或卡片区域 **「模型与池配置」**：
    - **角色模型配置表**：列出 6 个角色，每行提供「配额池下拉 + 模型下拉」，变更后点击「保存配置」即时落盘，并支持「恢复默认」。
    - **配额池与模型管理**：展示默认 `gemini_pro` 池（只读标识，可增删模型或保留内置）+ 支持「新增自定义池」（输入池 ID、显示名称、逗号/换行分隔的模型列表），以及编辑/删除自定义池。

### 4.3 脚本、Agent、Skill、Rule 与测试收口
- **`scripts/worker-dispatch.mjs`**：移除 `mcode-exec` 外部子进程执行与 MiniMax 限流切换逻辑；统一读取 `loadTeamConfig()` 中对应角色的 `{ pool, model }`，完成 brief 校验与隔离检查后返回 Antigravity 原生派工指令并记录事件（不再接受 CLI `--backend` 切池参数）。
- **`agents/*.md`、`rules/AGENTS.md`、`skills/code-team-workflow/SKILL.md`、`skills/dual-backend-router/SKILL.md`、`skills/code-team-dashboard/SKILL.md`、`README.md`、`hooks.json`**：
  - 统一更名为 `Code Team`，移除三池 / MiniMax / Claude 默认路由描述；
  - 明确说明默认仅 Gemini 池，角色模型以看板 UI 配置为准（派工前通过 `scripts/team-config.mjs show` 读取当前配置）；
  - 更新 `code-team-dashboard` 的 `sidecar://` 链接与提示。
- **`test/code-team-agy.test.mjs`**：更新原有三池测试，补充覆盖默认纯 Gemini 配置、UI 覆盖层读写/校验/重置、自定义池增删与 `worker-dispatch` 纯配置读取测试。

## 5. 验证标准

- `node --test test/code-team-agy.test.mjs` 全量通过。
- `scripts/lessons.mjs check` 自检通过。
- Antigravity `GetAllPlugins` 确认插件 `displayName: "Code Team"`、`name: "code-team"` 与 Skill/Agent 正常加载且无重名冲突。
