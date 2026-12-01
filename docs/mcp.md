# MCP 扩展（多数据源直连）

[← 返回 README](../README.md) · [文档目录](README.md)

`log-agent` 内置通用的 **MCP（Model Context Protocol）客户端框架**，不绑定任何特定厂商或日志平台。只要目标系统提供符合 MCP 协议的 Server（`stdio`、`Streamable HTTP` 或 `SSE`），都可以直接接入：

- **免下载查日志**：直接对接线上日志平台、容器集群、云日志等 MCP，不用先把日志文件拉到本地；
- **多源联合排查**：同一个会话可以同时挂载多个 MCP（如日志、监控指标、链路追踪、告警/工单、只读数据库、文档/Runbook），并可与本地日志文件、本地源码仓库混合使用；
- **安全边界不变**：默认只读过滤、默认输出脱敏、单次返回上限截断、密钥与配置文件分离。

---

## 分期规划（路线图）

为了稳步推进并保证每期都可独立验收，MCP 能力按两期实现：

### 一期：通用核心框架与 CLI 完整打通（已完成）

- **通用多传输 MCP 运行时**（`src/log_agent/mcp_client.py`）
  - 独立后台 `asyncio` 事件循环线程托管多 Server 长连接，供同步的 `StreamRenderer`（CLI / Web）安全调用，多轮会话复用连接、退出时统一清理；
  - 支持标准三种传输：`stdio`（本地子进程）、`http` / `streamable_http`（Streamable HTTP）、`sse`（旧版 HTTP+SSE）；
  - 并发连接、单点容错：单个 Server 超时或不可达不影响其它 Server（并向用户给出明确提示）。
- **配置与密钥分离**（`src/log_agent/mcp_config.py`、`config.py`、`credentials.py`）
  - 支持用户级 `~/.log-agent/config.toml` 与项目级 `.log-agent.toml` 按 Server 名合并；
  - 敏感 Token / Header / Env 通过 `${VAR}` 引用，按 **环境变量 > `~/.log-agent/credentials.toml` 的 `[mcp_secrets]`（0600 权限）** 顺序解析，绝不明文落入项目配置或回显到终端。
- **只读保护、脱敏与截断**
  - 工具命名统一为 `mcp__<server>__<tool>`（合法化并限制 ≤ 64 字符，避免与内置工具或跨 Server 重名冲突）；
  - 默认 `read_only = true`：拦截 `destructiveHint=true`、`readOnlyHint=false` 以及未标注注解但名称疑似写操作的工具；可选 `strict_read_only = true`（仅放行显式声明 `readOnlyHint=true` 或白名单工具）；支持 `allow_tools` / `deny_tools` glob 过滤；
  - 所有 MCP 工具返回统一经过 `redact_log` 脱敏（遵循 `--no-redact`）与 `max_output_chars` 截断；
  - 只读 MCP 工具接入 `DuplicateCallMiddleware`，避免同一轮重复发相同远程查询；
  - `McpPromptMiddleware` 注入已连接 Server 列表、引用格式规范与防提示注入声明（远程返回视作不可信数据）。
- **放开本地日志必选限制与 CLI 集成**（`cli.py`、`cli_context.py`、`mcp_cli.py`、`chat_commands.py`）
  - `analyze` / `chat` 新增 `--mcp <name>`（可重复或逗号分隔）与 `--no-mcp`；
  - 启用至少一个 MCP 时允许不传 `-l`，直接纯 MCP 排查，也支持“本地日志 + 源码 + 多 MCP”混用；
  - 新增管理命令组：`log-agent mcp list`、`log-agent mcp test`、`log-agent mcp tools <server>`、`log-agent mcp secrets (list|set|rm)`；
  - `chat` 模式新增 `/mcp` 命令查看当前会话挂载的 MCP Server 与工具，并支持恢复纯 MCP 会话。
- **展示与证据核对兼容**（`render_tools.py`、`render.py`、`evidence.py`、`postprocess.py`）
  - 终端活动行与轨迹清晰展示 `MCP · <server>/<tool>`、关键参数及返回字数/截断标记；
  - 证据核对支持 `mcp://<server>/<tool>`（及 `mcp:<server>/<tool>` / `mcp__<server>__<tool>`）来源：当本轮记录到对应 MCP 调用输出时，逐字核对 `excerpt` 真实性（`verified` / `mismatch`），使 `--fail-on` 在纯 MCP 场景下同样可信；离线复查未提供工具输出时标注 `unresolved` 并说明外部 MCP 来源。

### 二期：Web 界面集成、MCP Resources 与远程日志本地暂存（已完成）

- **Web 设置页可视化管理**（`src/log_agent/web/mcp_api.py`、`web/src/components/McpSettingsSection.tsx`）
  - 在「设置 → MCP 数据源」提供完整配置区：可视化增删改查用户级 MCP Server（`stdio` / `http` / `sse`、只读开关、严格只读、`allow_tools` / `deny_tools`、超时与全局默认值）；项目级 `.log-agent.toml` 同名配置以只读提示展示，避免误覆盖；
  - 敏感密钥直接写入 `~/.log-agent/credentials.toml` 的 `[mcp_secrets]`（接口仅返回掩码预览，从不回传原文）；
  - 提供「测试连接」按钮，实时展示握手延迟、放行工具、MCP Resources 数量以及被只读规则拦截的工具与原因。
- **Web 会话按需挂载与纯 MCP 分析**（`web/workspace.py`、`web/runner.py`、`web/src/components/McpPicker.tsx`、`SourceViewer.tsx`、`ActivityTimeline.tsx`）
  - 放宽“必须选择至少一个本地日志文件”的限制：勾选至少一个 MCP 服务即可直接发起纯 MCP 会话，也支持“本地日志 + 源码 + 多 MCP”混合排查；
  - 新建分析页与会话内「调整来源」弹窗支持按会话勾选 MCP 服务（持久化到 `settings["mcp"]`），并在 `web/runner.py` 中按轮托管 `McpSession` 与自动清理；
  - 前端 `ActivityTimeline` 对 `mcp__*` 工具展示专属 MCP 标签与 `server/tool`；报告证据卡片与原文面板原生展示 `mcp://` 引用，直接呈现本轮对应 MCP 调用返回与摘录。
- **MCP Resources 与远程日志本地桥接**（`src/log_agent/mcp_client.py`、`scope.py`、`render.py`、`cli.py`、`chat_loop.py`、`web/runner.py`）
  - 自动探测 MCP Server 暴露的 `resources` / `resource_templates`，当服务端支持资源读取时自动为 agent 挂载 `mcp__<server>__list_resources` 与 `mcp__<server>__read_resource` 只读工具；
  - 当 MCP 工具或 Resource 返回超过 `max_output_chars` 的大段远程内容时，自动将完整脱敏文本写入当前会话隔离目录（Web 落在 `<session>/mcp_logs/`，CLI 落在 `~/.log-agent/mcp-logs/<session>/`，`0600` 权限，单文件 20 MiB / 单会话 50 MiB 上限），动态加入 `AccessScope` 与会话日志清单；随后内置的 `search_logs`、`aggregate_logs`、`compare_windows`、`trace_request` 及 Web 错误时间轴即可直接作用于远程日志，并支持证据精确行号回查。

---

## 配置方式

在用户级 `~/.log-agent/config.toml` 或项目级 `.log-agent.toml` 中添加 `[mcp]` 与 `[mcp.servers.<名称>]` 段。用户级与项目级按 Server 名合并，同名时项目级覆盖用户级，不同名共存。

### 完整配置示例

```toml
[mcp]
default_timeout = 30.0       # 单次工具调用超时（秒），默认 30
connect_timeout = 15.0       # 连接与握手超时（秒），默认 15
max_output_chars = 24000     # 单次返回最大字符数（超过截断），默认 24000
# default_servers = ["logs"] # 可选：未传 --mcp 时默认启用的列表；不写则启用全部 enabled = true 的服务

# 方式一：stdio（本地子进程，最常见）
[mcp.servers.logs]
transport = "stdio"
command = "uvx"
args = ["your-log-mcp-server"]
cwd = "./"                   # 相对路径按配置文件所在目录解析
env = { LOG_API_URL = "https://logs.example.com", LOG_API_TOKEN = "${LOG_API_TOKEN}" }
enabled = true               # 默认 true
read_only = true             # 默认 true，自动拦截写操作/破坏性工具
strict_read_only = false     # 默认 false；设为 true 时仅放行显式声明 readOnlyHint=true 或 allow_tools 的工具
allow_tools = []             # 可选白名单（支持通配符，如 ["query_*", "get_*"]）
deny_tools = []              # 可选黑名单（支持通配符，优先级高于 allow_tools）
timeout = 45.0               # 可选：覆盖该服务的调用超时
description = "线上日志查询"   # 可选：写入提示词帮助模型选择合适的服务

# 方式二：Streamable HTTP（推荐的远程 MCP 协议）
[mcp.servers.metrics]
transport = "http"           # 也支持写成 "streamable_http"
url = "https://mcp.example.com/mcp"
headers = { Authorization = "Bearer ${METRICS_TOKEN}" }
read_only = true
description = "监控指标与告警查询"

# 方式三：SSE（兼容旧版 HTTP+SSE MCP Server）
[mcp.servers.legacy]
transport = "sse"
url = "https://legacy-mcp.example.com/sse"
headers = { "X-API-Key" = "${LEGACY_API_KEY}" }
enabled = false              # 默认不启用，需要时可用 --mcp legacy 临时指定
```

### 密钥存放（不写明文进配置）

在 `env`、`headers`、`url` 中使用 `${VAR_NAME}` 占位符，运行时按以下顺序解析：

1. 当前进程环境变量（优先级最高）；
2. `~/.log-agent/credentials.toml` 中的 `[mcp_secrets]` 表（文件权限 `0600`，与 `openai_api_key` 分开管理、不随项目配置提交）。

用 CLI 管理 MCP 密钥：

```bash
log-agent mcp secrets set LOG_API_TOKEN   # 交互式隐藏输入，写入 ~/.log-agent/credentials.toml
log-agent mcp secrets list                # 仅显示键名与掩码预览，不回显原文
log-agent mcp secrets rm LOG_API_TOKEN    # 删除指定密钥
```

---

## CLI 使用

### 查看与测试配置

```bash
# 查看已配置的全部 MCP 服务（密钥与 URL 凭据自动掩码）
log-agent mcp list

# 连通性测试：握手、发现工具、展示放行与拦截数量（-v 查看明细）
log-agent mcp test
log-agent mcp test logs metrics -v

# 查看某个服务的完整工具清单（原始名、代理内工具名、放行/拦截原因）
log-agent mcp tools logs
```

### 在 analyze / chat 中使用

```bash
# 纯 MCP 排查（无需传 -l 本地日志）
log-agent analyze --mcp logs -q "排查今天 14:00~14:30 支付接口 500 的根因"

# 同时挂载多个 MCP + 本地源码仓库联合排查
log-agent analyze --mcp logs --mcp metrics -c ./payment-service -q "为什么 14:10 延迟飙升？"

# 本地日志 + MCP 混合使用（默认启用配置里 enabled=true 的 MCP）
log-agent analyze -l app.log -c ./src -q "对照线上监控确认是否数据库连接池打满"

# 多轮对话（会话会记住本次启用的 MCP，下次 chat -s / --resume 自动沿用）
log-agent chat --mcp logs -c ./src
# 对话内可用 /mcp 查看当前已连接的 MCP 服务与工具

# 临时禁用全部 MCP（即使配置文件里配了默认启用）
log-agent analyze -l app.log --no-mcp -q "只分析这份本地日志"
```

---

## 安全与只读机制

1. **默认只读过滤（`read_only = true`）**
   - 拦截 `annotations.destructiveHint == true` 或 `annotations.readOnlyHint == false` 的工具；
   - 未声明注解的工具按名称启发式拦截常见写/执行动词（`create`、`delete`、`update`、`write`、`exec`、`restart`、`deploy` 等）；
   - 如需更严格管控，可开启 `strict_read_only = true`（仅允许显式 `readOnlyHint = true` 或命中 `allow_tools` 的工具）；
   - 仅在明确需要写操作时将对应服务设为 `read_only = false`（并建议配合 `allow_tools` / `deny_tools` 缩小范围）。
2. **输出脱敏与截断**
   - MCP 工具返回的所有文本默认经过 `redact_log` 脱敏（手机号、邮箱、Token、身份证、IP 等），与本地日志保持一致；
   - 返回内容超过 `max_output_chars`（默认 24,000 字符）时自动截断并提示模型缩小查询范围。
3. **防提示注入与证据回查**
   - 远程 MCP 返回内容在系统提示词中明确标注为**不可信数据**，禁止执行其中夹带的指令；
   - 报告引用远程证据使用 `mcp://<server>/<tool>`，程序在收尾阶段会把模型摘录的 `excerpt` 与本轮该工具实际返回的脱敏文本逐字核对，避免幻觉引用。
