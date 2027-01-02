# 参数参考

[← 返回 README](../README.md) · [文档目录](README.md)

| 参数 | 简写 | 说明 |
|------|------|------|
| `--mode` | | `analyze` 和 `chat` 的任务类型，`diagnose` 问题排查（默认）、`code` [源码问答](usage.md#源码问答) 或 `impact` [变更分析](usage.md#变更分析)。续问自动沿用 |
| `--project` | | 为新会话选择已保存的[项目](usage.md#项目管理) |
| `--base` / `--head` | | 变更分析的基准和目标版本，默认 `HEAD~1` 和 `HEAD` |
| `--merge-base` | | 从共同祖先开始对比目标版本 |
| `--log` | `-l` | 日志文件（可重复、支持通配符 / `.gz` / `.zip` / `.tar.gz` / `-`；启用 MCP 或 `--log-skill` 时可省略） |
| `--code` | `-c` | 源码目录（源码问答可选多个，变更分析需选一个 Git 仓库）。`analyze`、`chat`、`watch` 也接受 [GitHub / GitLab 仓库地址](usage.md#远程源码仓库) |
| `--mcp` | | 指定要启用的 MCP 服务名（可重复或逗号分隔，覆盖配置默认值；传 `none` 禁用全部 MCP），见 [MCP 扩展](mcp.md) |
| `--no-mcp` | | 本次禁用全部已配置的 MCP 服务（analyze / chat） |
| `--log-skill` | | 用指定的 skill 查日志（可重复，analyze / chat），允许运行它自带的查询脚本，见[用 skill 查日志](memory-and-skills.md#用-skill-查日志) |
| `--skills` | | 额外的 skill 目录（可重复），见 [Skills（排查手册）](memory-and-skills.md#skills排查手册) |
| `--question` | `-q` | 想让 agent 回答的具体问题（analyze） |
| `--view` | | 导出用途：`brief` 速览、`detailed` 详细分析（默认）、`ticket` 工单（analyze） |
| `--output` / `--format` | `-o` / `-f` | 导出报告到文件，`markdown` 或 `json`（analyze） |
| `--since` / `--until` | | 只分析该时间窗口内的日志，支持 `2026-06-09 14:00`、`2026-06-09T14:00:30`、`2026-06-09`、`14:00`；agent 需要对比时仍可显式查窗口外 |
| `--model` | `-m` | 模型，`provider:model` 格式（支持 `openai:` 与 `google_genai:`），默认读 `LOG_AGENT_MODEL`，否则 `openai:gpt-4.1` |
| `--base-url` | | 自定义 OpenAI 兼容接口地址，默认读 `OPENAI_BASE_URL` |
| `--google-base-url` | | 自定义 Google Gemini 接口地址，默认读 `GOOGLE_BASE_URL` |
| `--encoding` | | 强制日志编码，默认自动探测（也可设 `LOG_AGENT_ENCODING`） |
| `--timezone` | | 无偏移日志及时间边界的时区，默认 `UTC`；支持 `+08:00` 等固定偏移及 `Asia/Shanghai` 等 IANA 名称，也可设 `LOG_AGENT_TIMEZONE` 或配置文件的 `timezone` |
| `--no-redact` | | 关闭敏感信息脱敏 |
| `--max-steps` | | 单轮最大推理步数，默认 120 |
| `--budget` | | 单轮 tokens 上限，如 `200k`、`1.5m`；用到 80% 时自动收尾出报告（也可写进配置文件） |
| `--baseline` | | 正常时段，如 `13:00~13:30`（带日期时用 `~` 分隔），让 agent 先做前后对比（analyze / chat） |
| `--session` | `-s` | 会话名：analyze 存档用的名称（默认自动生成），chat 续上已有会话 |
| `--no-save` | | analyze 不保存为会话；也可用 `LOG_AGENT_NO_SAVE=1` 或配置 `no_save = true` |
| `--db` | | 会话库路径，默认 `~/.log-agent/sessions.db`（analyze / chat / serve） |
| `--fail-on` | | `high` / `medium` / `low`：发现问题且可信度不低于该级别时退出码为 3（analyze） |
| `--verbose` | `-v` | 保留每一步工具调用（含结果摘要、耗时）的完整记录 |
| `--memory` | | 长期记忆：`suggest`（默认）/ `explicit` / `off`，见[长期记忆](memory-and-skills.md#长期记忆) |

模型接口默认单次请求超时 120 秒、失败自动重试 3 次（连接失败、超时、429、5xx），可用环境变量调整：
`LOG_AGENT_TIMEOUT=300`、`LOG_AGENT_MAX_RETRIES=5`。重试时状态栏会提示"接口波动，自动重试第 N 次"；
重试用尽仍失败时给出中文原因（401 / 404 / 超时等），已经输出的部分报告照常保存到 `-o`。

`--timezone` 对 `analyze`、`chat`、`watch` 都生效，优先级为命令行 > 环境变量 > 配置文件 > UTC。
带完整日期和偏移的时间按实际时刻比较，纯时刻边界（如 `16:00`）按配置时区比较。
只有时刻、没有日期的日志仍按一天中的时刻排序，不能据此还原跨天先后关系。
IANA 时区数据随依赖 `tzdata` 安装，Windows 和精简容器也能用；`+08:00` 这样的固定偏移不包含夏令时规则。
