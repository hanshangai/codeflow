# CodeFlow

CodeFlow 桌面端采用 Apache-2.0 开源。

## 源码开发或使用

需要 Node.js 22.16.0+（22.x）或24.x，以及 pnpm 10.14.0。包含 npm 12.2.2 的桌面资源构建需要 Node.js 22.22.2+ 或24.15.0+。

首次安装：

```sh
pnpm install --frozen-lockfile
```

一条命令启动源码桌面：

```sh
pnpm dev:desktop:source
```

如果需要连接生产服务端，在仓库根 `env/.env.local` 中设置（没有该文件就新建）：

```sh
VITE_CODEFLOWAI_SERVER_WS_ORIGIN=wss://codeflowai.cn
```

然后运行 `pnpm dev:desktop:source`。也可以只在当前终端临时设置：

```powershell
# Windows PowerShell
$env:VITE_CODEFLOWAI_SERVER_WS_ORIGIN="wss://codeflowai.cn"; pnpm dev:desktop:source
```

```sh
# macOS / Linux
VITE_CODEFLOWAI_SERVER_WS_ORIGIN=wss://codeflowai.cn pnpm dev:desktop:source
```

登录服务地址由 Web 侧该变量决定。

测试使用 `pnpm test`；

桌面本地源构建 `pnpm release:desktop`。社区构建不会获得官方升级或服务发布权限。Server 不包含于本仓库。
