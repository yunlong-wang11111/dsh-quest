# server.json（MCP Registry 元数据）

本文件遵循 [MCP Registry 规范](https://github.com/modelcontextprotocol/registry)，供官方 Registry 与各类 MCP 目录
（Smithery / Glama / mcp-get 等）索引、生成工具文档页。

## 字段说明

| 字段 | 含义 |
|---|---|
| `name` | 反向域名命名空间（GitHub 仓库用 `io.github.<用户>/<仓库>`），**全局唯一** |
| `packages[].identifier` | npm 包名，目录据此生成 `npx -y dsh-quest-service` 启动配置 |
| `transport` | stdio（MCP 客户端直接拉起子进程） |
| `environment` | 可选环境变量；`QUEST_HOME` 自定义数据目录 |

## 发布新版本时

同步修改 `version` 与 `packages[].version`（与 `package.json` 保持一致），再提交到 main 即可——
官方 Registry 会按命名空间校验 GitHub 仓库所有权，无需单独上传构建产物。

## 提交到官方 Registry

```bash
npx @modelcontextprotocol/sdk publish-server \
  --server-json ./server.json \
  --github-owner yunlong-wang11111 \
  --github-repo dsh-quest
```

首次提交需要在 GitHub 上为 Registry 的 GitHub App 授权（一次性网页确认）。
