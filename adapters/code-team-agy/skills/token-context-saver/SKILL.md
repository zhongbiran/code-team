---
name: token-context-saver
description: 上下文与 Token 成本压缩硬纪律。防止子代理/CLI 出现整文件通读、全量日志刷屏、单包过大导致 cacheRead 飙升到数十万/数百万 Token。在 Overmind 拆包与 Worker/Coder 执行前挂载。
---

# Token & Context Saver（上下文瘦身铁律）

**核心公式**：`总成本 ≈ toolCalls × 平均上下文长度`（`cacheRead` 占总 Token 消耗的 85%~95%）。每多一次无意义的工具调用或整文件读取，都会把之前的历史再乘一遍。

## 5 条强制压缩动作
1. **先 `rg -n` 定位，再局部 `read_file`**：
   - 严禁不经搜索直接通读大文件；`read_file` 每次只读目标函数前后 **≤ 120 行**；已读过的行禁止重复读取。
2. **命令行输出截断与精准过滤**：
   - 跑编译或测试必须加过滤条件或尾部截断（如 `--filter ... | tail -n 30`、`npm test -- ...`），严禁把数百行进度条或历史成功用例打印进上下文。
3. **单包体积硬拆上限（≤ 6 文件）**：
   - 前端或后端单个 Brief 文件归属超过 **6 个文件** 必须拆分为 API/View/Modal 或 Service/Endpoint 两包，避免上下文滚雪球突破 `180k` 软上限。
4. **Worker 低推理与轻量模式**：
   - 执行层（`mcode` Worker / Explore）默认强制 `--effort low --mode lightweight`，把复杂决策交给原生 `--advisor`（如 `MiniMax-m4`）或前置 Coder 契约，不让 Flash 模型空转思考。
5. **禁止无授权全量回归**：
   - Worker 仅跑「编译闸 + 本包专项测试」，全量回归留给主会话或 Verify 收尾一次跑完，严禁每个子代理都重复跑全仓测试。
