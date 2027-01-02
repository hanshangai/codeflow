# CodeFlow

[English](README.en.md) | 简体中文

[![GitHub stars](https://img.shields.io/github/stars/hanshangai/codeflow?style=social)](https://github.com/hanshangai/codeflow/stargazers)
[![License](https://img.shields.io/github/license/hanshangai/codeflow)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/hanshangai/codeflow)](https://github.com/hanshangai/codeflow/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-2f6feb)](https://codeflowai.cn/download/)

**开源的 AI Native 开发工作台**

它的 Super Agent 是“总调度”，协调产品经理、技术专家、评审专家、测试专家、交付专员等专家 Agent，从需求澄清一路自主推进到可验收交付。你也可以自定义专家和协作模式，让 Super Agent 按团队的研发方法组织任务。

[下载桌面版](https://codeflowai.cn/download/) · [源码启动](#源码开发) · [Wiki](https://github.com/hanshangai/codeflow/wiki) · [参与贡献](CONTRIBUTING.md) · [English](README.en.md)

![CodeFlow 桌面工作台，展示 Super Agent 任务的测试结果和五位专家的执行状态](apps/web/public/images/landing/desktop-workbench.png)

## 一次任务如何完成

以「为导出功能增加权限校验」为例。

1. 在工作区的会话中描述需求，与 Super Agent 澄清权限规则和验收条件，例如无权限用户无法发起导出。
2. 确认启动后，Super Agent 按团队协作模式调度专家完成实现、评审和测试，并在需要时让你确认。
3. 在同一工作区查看改动、测试结果和交付记录，按验收条件检查结果。

## AI团队协作架构

![四层 AI 团队协作架构，从 Super Agent、五位产研专家、协作资源到 Claude、Codex、Antigravity 与 DSH 执行引擎](apps/web/public/images/landing/ai-team-architecture.svg)

Super Agent 按团队协作模式分派任务。专家使用项目规格、技能、MCP 和工具，通过 Claude、Codex、Antigravity 或 DSH 引擎执行，可选 GPT、Claude、Gemini、DeepSeek、GLM、Qwen 等模型，也支持自定义模型；可选模型取决于所用引擎、渠道和配置。

## 核心能力

- **自定义专家和协作模式**。在画布中设置专家、任务节点和人工确认点，为专家绑定规格、技能与工具。
- **可视化规格管理**。集中维护需求、项目约束和验收标准，执行时按规格约束，交付后可回看依据。
- **切换引擎与模型**。按任务选择 Claude、Codex、Antigravity 或 DSH 引擎，从可用渠道选用模型。
- **协作度量**。查看任务耗时、模型用量和执行记录，复盘一次任务如何完成。

![CodeFlow 协作画布，展示内置研发流程中的角色节点、返工路径和人工确认点](apps/web/public/images/landing/desktop-workflow.png)

## 快速开始

1. [下载并安装 CodeFlow 桌面版](https://codeflowai.cn/download/)。
2. 添加或选择本地工作区，配置可用的执行引擎和模型。
3. 新建会话并选择 **Super Agent**。描述需求，澄清后发送 `确认启动 Super Agent`。

## 源码开发

在仓库根目录使用 Node.js 22.16.0 及以上的 22.x 或 24.x，以及 pnpm 10.14.0。

```sh
pnpm install --frozen-lockfile
pnpm dev:desktop:source
```

<details>
<summary>连接官方服务、测试与本地打包</summary>

需要连接官方服务时，在仓库根下创建或编辑 `env/.env.local`，加入下面的配置，然后重新启动源码桌面。

```dotenv
VITE_CODEFLOWAI_SERVER_WS_ORIGIN=wss://codeflowai.cn
```

也可以在当前终端临时设置。

```powershell
# Windows PowerShell
$env:VITE_CODEFLOWAI_SERVER_WS_ORIGIN="wss://codeflowai.cn"; pnpm dev:desktop:source
```

```sh
# macOS / Linux
VITE_CODEFLOWAI_SERVER_WS_ORIGIN=wss://codeflowai.cn pnpm dev:desktop:source
```

- **测试**。`pnpm test`
- **本地构建桌面安装包**。`pnpm release:desktop`。包含 npm 12.2.2 的桌面资源需要 Node.js 22.22.2 及以上的 22.x，或 24.15.0 及以上的 24.x。

</details>

## 开源范围与贡献

公开仓库包含 [Desktop](apps/desktop)、[Client](apps/desktop/client)、[Web](apps/web) 和 [shared](packages/shared)，采用 [Apache-2.0](LICENSE) 许可。Server 独立维护。社区构建的使用与分发遵循[许可证说明](LICENSES.md)，官方升级签名和服务发布权限由官方管理。

[Wiki](https://github.com/hanshangai/codeflow/wiki) · [贡献指南](CONTRIBUTING.md) · [安全问题报告](SECURITY.md)

## 关注与支持

如果 CodeFlow 对你有帮助，欢迎在 GitHub 上点一个 Star，让更多开发者看到这个项目。

[![Star on GitHub](https://img.shields.io/github/stars/hanshangai/codeflow?style=social)](https://github.com/hanshangai/codeflow/stargazers)

- 使用文档：[Wiki](https://github.com/hanshangai/codeflow/wiki)
- 问题与建议：[提交 Issue](https://github.com/hanshangai/codeflow/issues)
- 参与开发：[贡献指南](CONTRIBUTING.md)
- 版本更新：[Releases](https://github.com/hanshangai/codeflow/releases) · [更新日志](https://codeflowai.cn/upgrade)

## 官方交流群与微信公众号

| 官方交流群 | 微信公众号 |
| --- | --- |
| <img src="apps/web/public/images/contact/wechat-group-qr.png" alt="CodeFlow 官方交流群二维码" width="220" /> | <img src="apps/web/public/images/contact/official-account-qr.jpg" alt="CodeFlow 微信公众号二维码" width="220" /> |
| 扫码加入 CodeFlow 官方交流群 | 扫码关注 CodeFlow 微信公众号 |
