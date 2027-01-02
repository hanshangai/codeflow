# CodeFlow

English | [简体中文](README.md)

[![GitHub stars](https://img.shields.io/github/stars/hanshangai/codeflow?style=social)](https://github.com/hanshangai/codeflow/stargazers)
[![License](https://img.shields.io/github/license/hanshangai/codeflow)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/hanshangai/codeflow)](https://github.com/hanshangai/codeflow/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-2f6feb)](https://codeflowai.cn/download/)

**An open-source AI-native development workbench**

Its Super Agent acts as the orchestrator, coordinating expert agents including the Product Manager, Tech Expert, Review Expert, Test Expert and Delivery Specialist — from requirement clarification all the way to verified delivery. You can also define your own experts and collaboration workflows, and let the Super Agent organize tasks around your team's engineering process.

[Download desktop app](https://codeflowai.cn/download/) · [Run from source](#run-from-source) · [Wiki](https://github.com/hanshangai/codeflow/wiki) · [Contributing](CONTRIBUTING.md) · [简体中文](README.md)

![CodeFlow desktop workbench showing Super Agent task results and five experts at work](apps/web/public/images/landing/desktop-workbench.png)

## How one task gets done

Take "add permission checks to the export feature" as an example.

1. Describe the requirement in a workspace session and clarify permission rules and acceptance criteria with the Super Agent, for example that unauthorized users cannot start an export.
2. After you confirm, the Super Agent schedules experts according to the team workflow to implement, review and test, and asks for your confirmation when needed.
3. Review the diff, test results and delivery record in the same workspace, and verify the result against the acceptance criteria.

## AI team collaboration architecture

![Four-layer AI team collaboration architecture: Super Agent, five built-in experts, collaboration resources, and Claude, Codex, Antigravity and DSH execution engines](apps/web/public/images/landing/ai-team-architecture.svg)

The Super Agent dispatches tasks according to the team workflow. Experts use project specifications, skills, MCP servers and tools, and execute through the Claude, Codex, Antigravity or DSH engine. Supported models include GPT, Claude, Gemini, DeepSeek, GLM and Qwen, plus custom models; available models depend on the engine, channel and configuration.

## Core capabilities

- **Custom experts and workflows.** Configure experts, task nodes and human confirmation gates on a canvas, and bind specifications, skills and tools to each expert.
- **Visual specification management.** Keep requirements, project constraints and acceptance criteria in one place; execution follows these specifications, and the evidence stays reviewable after delivery.
- **Switch engines and models.** Choose the Claude, Codex, Antigravity or DSH engine per task and pick models from available channels.
- **Collaboration metrics.** Review task duration, model usage and execution records to see how a task was completed.

![CodeFlow collaboration canvas showing role nodes, rework paths and human confirmation gates in the built-in workflow](apps/web/public/images/landing/desktop-workflow.png)

## Quick start

1. [Download and install CodeFlow Desktop](https://codeflowai.cn/download/).
2. Add or select a local workspace and configure an available engine and model.
3. Create a session and select **Super Agent**. Describe your requirement and send `确认启动 Super Agent` after clarification.

## Run from source

Use Node.js 22.16.0+ (22.x) or 24.x, and pnpm 10.14.0, at the repository root.

```sh
pnpm install --frozen-lockfile
pnpm dev:desktop:source
```

<details>
<summary>Connect to the official service, test, and build locally</summary>

To connect to the official service, create or edit `env/.env.local` at the repository root with the following configuration, then restart the desktop app from source.

```dotenv
VITE_CODEFLOWAI_SERVER_WS_ORIGIN=wss://codeflowai.cn
```

You can also set it temporarily in the current terminal.

```powershell
# Windows PowerShell
$env:VITE_CODEFLOWAI_SERVER_WS_ORIGIN="wss://codeflowai.cn"; pnpm dev:desktop:source
```

```sh
# macOS / Linux
VITE_CODEFLOWAI_SERVER_WS_ORIGIN=wss://codeflowai.cn pnpm dev:desktop:source
```

- **Test.** `pnpm test`
- **Build a local desktop installer.** `pnpm release:desktop`. Desktop resources including npm 12.2.2 require Node.js 22.22.2+ (22.x) or 24.15.0+ (24.x).

</details>

## Open-source scope and contributing

This repository contains [Desktop](apps/desktop), [Client](apps/desktop/client), [Web](apps/web) and [shared](packages/shared) under the [Apache-2.0](LICENSE) license. The Server is maintained separately. Community builds follow the [license notes](LICENSES.md); official update signing and service releases remain managed by the maintainers.

[Wiki](https://github.com/hanshangai/codeflow/wiki) · [Contributing](CONTRIBUTING.md) · [Security reports](SECURITY.md)

## Support the project

If CodeFlow helps you, please give the repository a star on GitHub so more developers can find it.

[![Star on GitHub](https://img.shields.io/github/stars/hanshangai/codeflow?style=social)](https://github.com/hanshangai/codeflow/stargazers)

- Documentation: [Wiki](https://github.com/hanshangai/codeflow/wiki)
- Questions and ideas: [open an issue](https://github.com/hanshangai/codeflow/issues)
- Contribute code: [contributing guide](CONTRIBUTING.md)
- Release notes: [Releases](https://github.com/hanshangai/codeflow/releases) · [Changelog](https://codeflowai.cn/upgrade)

## Community

| WeChat group | WeChat Official Account |
| --- | --- |
| <img src="apps/web/public/images/contact/wechat-group-qr.png" alt="CodeFlow official WeChat group QR code" width="220" /> | <img src="apps/web/public/images/contact/official-account-qr.jpg" alt="CodeFlow WeChat Official Account QR code" width="220" /> |
| Scan to join the official CodeFlow WeChat group | Scan to follow the CodeFlow WeChat Official Account |
