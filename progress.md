# SDD ledger — plan: codeflow-docs/superpowers/plans/2026-12-15-session-stream-compaction.md

## Preflight scan

| 范围 | 共享文件/接口 | 检查结果 | 裁决 |
|---|---|---|---|
| Task 1 ↔ Task 2 | `apps/web/src/features/messages/components/items/message-item.vue`；Task 1 产出长消息本地状态，Task 2 消费该状态补充溢出样式 | 共享同一组件，不能并发修改；Task 2 串行等待 Task 1 评审通过 | 按串行执行，避免冲突 |
| Task 1 ↔ Task 3 | MessageItem 行为；Task 3 回归既有聊天和 Super Agent | Task 3 只验证，不预期改源码 | 任务 3 放到全部实现后执行 |
| Task 2 ↔ Task 3 | E2E 入口；Task 2 增加长消息用例，Task 3 执行既有回归 | 可共用同一 E2E 文件，但先由 Task 2 添加，再由 Task 3 验证 | 串行执行 |
| Task 1 自洽 | `message-item.vue` 与聚焦测试 | 计划允许没有合适组件测试时只改组件；需由实现 Agent 说明测试边界 | 若无合适测试，保留 E2E 作为行为验证 |
| Task 2 自洽 | MessageItem 样式与 E2E 断言 | 要求展开高度变化、横向溢出和移动视口 | 由 E2E 聚焦覆盖 |
| Task 3 自洽 | 既有回归命令与设计验收 | 不新增业务行为 | 完成后统一运行 |

## Rulings

- Ruling: Task 1 和 Task 2 不并发 — 两者都可能修改 `message-item.vue`，并发会造成覆盖和评审边界不清。
- Ruling: 不强制新增 MessageItem 单测 — 当前仓库没有明显的 MessageItem 组件测试入口；先复用已有消息列表测试或 E2E，避免为单一 UI 状态引入额外测试框架。
- Ruling: 不提交或推送 — 设计文档 Delivery Boundary 明确本计划只完成代码和验证，提交/推送需要新的明确指令。