# 配置

[← 返回 README](../README.md) · [文档目录](README.md)

## 引导式配置（init）

第一次用推荐直接跑 `log-agent init`，它会依次：

1. **检查 API Key**：没设置时给出当前平台的设置命令；也可以当场粘贴一次 Key 只用于本次验证。**Key 不会写进配置文件。**
2. **选模型**：先问网关地址（回车用官方接口），有 Key 时从接口拉取可用模型列表供选择（拉不到就用常用模型列表），可选地发一次最小请求验证 Key 和模型名。
   带用户名密码或查询参数的网关地址不会写进文件，会提示你放到 `OPENAI_BASE_URL`。
3. **抽样日志识别格式**：默认取当前目录和 `logs/`、`log/` 下最近改动的 `*.log` / `*.log.gz`，只看每份的前 2000 行，
   报告编码、格式分布和级别分布。日志时间不带时区时询问 `timezone`；未识别的行超过 30% 时，
   在配置里附上一份注释掉的 `[[log_formats]]` 模板，`sample` 填的是一行未识别的真实日志（已脱敏）。
4. **源码目录**：当前目录像代码仓库（有 `.git`、`pyproject.toml`、`pom.xml`、`package.json`、`go.mod` 等）时，询问是否写入 `code = ["."]`。
5. **生成 `.log-agent.toml`**：先用真实的配置加载逻辑校验一遍、展示预览，确认后写入。

```bash
log-agent init                                   # 交互式
log-agent init --yes                             # 不提问，全部用检测到的默认值（脚本 / CI）
log-agent init -y -l 'logs/*.log' -m openai:qwen-max --base-url https://gw.example.com/v1 --timezone +08:00 --ping
```

| 参数 | 说明 |
|------|------|
| `--log` / `-l` | 抽样的日志，可重复、支持通配符；不传时自动发现 |
| `--model` / `-m`、`--base-url`、`--code` / `-c`、`--timezone` | 直接指定，对应步骤不再提问 |
| `--ping` / `--no-ping` | 是否发一次最小请求验证 Key；默认交互模式下询问、`--yes` 时不验证 |
| `--yes` / `-y` | 不提问 |
| `--force` | 覆盖已有的 `.log-agent.toml`（否则拒绝覆盖） |

退出码：0 已生成；1 已生成但显式要求的 `--ping` 失败；2 没有生成（取消、文件已存在等）。
几点细节：

- 设置了 `LOG_AGENT_CONFIG` 时，运行时只读它指向的文件（加上用户级配置），所以 `init` 会写到那个文件而不是项目里的
  `.log-agent.toml`；`code` 等相对路径也按那个文件所在目录计算。不想这样的话先 `unset LOG_AGENT_CONFIG`。
- 验证（ping）和拉取模型列表用的是**运行时实际会用的**模型和网关：环境变量 `LOG_AGENT_MODEL` / `OPENAI_BASE_URL`
  会覆盖配置文件，init 会明确提示覆盖关系。显式给出的网关地址因为带凭据被拒绝时，直接跳过验证和模型列表，
  不会把 Key 发到其它地址。
- 带用户名密码、查询参数或 `#` 片段的网关地址不会写进文件，也不会作为提示的默认值显示出来。
- 提示里的路径一律用 `/`（Windows 上也能直接用），含空格时 Windows 用双引号、macOS / Linux 用 shell 引号。

只想要一份全是注释的空模板，用 `log-agent config --init`。

## 配置 API Key

每个团队成员各自设置自己的 OpenAI key（不要写进代码或仓库）。

### 在网页里设置（使用 `serve` 时推荐）

`log-agent serve` 打开后进入侧边栏「Settings」，填写 API Key、接口地址和默认模型，点「测试连接」确认后保存，立即生效。
Key 保存在 `~/.log-agent/credentials.toml`（权限 0600），不写进 `config.toml`；命令行的 `analyze` / `chat` / `doctor` 也会读取它。
环境变量 `OPENAI_API_KEY` 优先级更高：设置了环境变量时以环境变量为准，网页里会显示为锁定。详见 [Web 界面 · 设置](web.md#设置)。

也可以照常用环境变量，不同系统设置方式不同：

### macOS / Linux

```bash
export OPENAI_API_KEY="sk-..."
```

写进 `~/.zshrc` 或 `~/.bashrc` 可永久生效。

### Windows（PowerShell）

```powershell
# 仅当前会话生效
$env:OPENAI_API_KEY="sk-..."

# 永久生效（写入用户环境变量，需重开终端）
setx OPENAI_API_KEY "sk-..."
```

### Windows（CMD）

```cmd
:: 仅当前会话生效
set OPENAI_API_KEY=sk-...

:: 永久生效（需重开终端）
setx OPENAI_API_KEY "sk-..."
```

> 提示：用 `setx` 设置后，需要**重新打开终端**才能读到新变量。

### 自定义接口地址（可选）

如果你用的是自建网关、代理或第三方 OpenAI 兼容服务，可以指定 base URL。两种方式任选其一：

```bash
# 方式一：环境变量（推荐，团队统一配置）
export OPENAI_BASE_URL="https://your-gateway.com/v1"

# 方式二：命令行参数（临时覆盖）
log-agent analyze -l app.log --base-url https://your-gateway.com/v1
```

命令行参数 `--base-url` 优先级高于环境变量。`analyze`、`chat`、`watch` 和 `serve` 都支持。

### Google Gemini 模型（可选）

内置支持 Google Gemini 原生协议（基于 `langchain-google-genai`），与 OpenAI 保持一致，同样支持单独配置 API Key 与自定义代理地址，且支持和 OpenAI 混搭分层（例如主模型用 Gemini、子代理/收尾用 OpenAI，或反过来）：

- **模型写法**：`google_genai:<model>`（例如 `google_genai:gemini-2.5-pro`、`google_genai:gemini-2.5-flash`；也兼容 `google:` / `gemini:` 简写与裸 `gemini-*` 模型名）。
- **API Key**：在网页「设置 → 模型与连接 → 连接凭证」切到 **Google Gemini** 标签填写（写入 `~/.log-agent/credentials.toml`，权限 0600），或通过环境变量 `GOOGLE_API_KEY`（回退 `GEMINI_API_KEY`）提供。
- **自定义接口地址**：在网页设置页填写「Google 接口地址」，或在配置文件写 `google_base_url`，或设置环境变量 `GOOGLE_BASE_URL`，或传入命令行 `--google-base-url`（支持自动识别尾部 `/v1` / `/v1beta` / `/v1alpha`）。

```bash
export GOOGLE_API_KEY="AIza..."
export GOOGLE_BASE_URL="https://your-gemini-gateway.example.com/v1beta"  # 可选
log-agent analyze -l app.log -m google_genai:gemini-2.5-pro
```

### 配置文件（可选）

不想每次都写 `-m`、`--base-url`、`-c`，可以放进配置文件：

```bash
log-agent init           # 引导式生成（见上文「引导式配置」）
log-agent config --init   # 只生成带注释的空模板
log-agent config          # 查看加载了哪些配置文件、各项最终取值
```

```toml
# .log-agent.toml（放在项目根目录，子目录里运行也能找到）
model = "openai:qwen-max"
base_url = "https://your-gateway.com/v1"
code = ["../sms-service"]   # 相对路径以本文件所在目录为准
timeout = 180               # 单次模型请求超时（秒）
max_retries = 5
timezone = "+08:00"         # 无偏移日志和时间边界使用的时区；默认 UTC

[analyze]                   # 只对 analyze 生效
verbose = true
```

配好以后命令可以缩成 `log-agent analyze -l app.log -q "为什么降级到 nexmo"`。

- 查找顺序：用户级 `~/.log-agent/config.toml` → 项目级 `.log-agent.toml`（从当前目录逐级向上找最近的一个，覆盖用户级）；
  也可以用环境变量 `LOG_AGENT_CONFIG` 直接指定文件。
- 优先级：命令行参数 > 环境变量（`LOG_AGENT_MODEL`、`OPENAI_BASE_URL` 等）> 配置文件 > 内置默认值。
- 支持的键：`model`、`base_url`、`google_base_url`、`code`、`encoding`、`timezone`、`no_redact`、`max_steps`、`verbose`、`timeout`、`max_retries`、
  `memory`、`skills`、`[mcp]` / `[mcp.servers.<name>]`（见 [MCP 扩展](mcp.md)）、模型分层的 `subagent_model` / `post_model` / `fallback_models`（见下文）、排查经验的 `experience` / `experience_reflection`，
  以及 analyze / chat 使用的 `db`、analyze 专用的 `no_save`。写错的键会给出提示并忽略。
- 排查经验（见[长期记忆与 Skills](memory-and-skills.md#排查经验自我进化)）：`experience = false` 关闭经验注入，
  `experience_reflection = true` 开启每轮结束后的在线复盘（默认关闭，网页设置页也能切换）。
- **API key 不支持写进配置文件**，仍然用 `OPENAI_API_KEY` / `GOOGLE_API_KEY`（或 `GEMINI_API_KEY`）环境变量，避免 key 跟着项目文件被提交。

### 模型分层

一次排查里的模型调用分三类，可以各配一个模型，把贵的模型留给真正需要推理的地方：

| 配置项 | 环境变量 | 用在哪 | 缺省 |
|--------|----------|--------|------|
| `model` | `LOG_AGENT_MODEL` | 主代理：规划、取证、写最终报告 | 必填 |
| `subagent_model` | `LOG_AGENT_SUBAGENT_MODEL` | 子代理：主代理委派的具体子问题（取证） | 沿用主模型 |
| `post_model` | `LOG_AGENT_POST_MODEL` | 收尾：整理结构化报告、按证据回查修正结论、排查经验的挑选 / 复盘 / 合并、网页里的相关追问。只整理不取证，适合便宜、快、结构化输出稳定的模型 | 沿用子代理模型，都没设就用主模型 |
| `fallback_models` | `LOG_AGENT_FALLBACK_MODELS` | 备用：主模型重试后仍失败（429 / 5xx / 超时）时按顺序切换（配置文件里写列表，环境变量用逗号分隔） | 无 |

```toml
model = "openai:x-ai/grok-4.7"
subagent_model = "openai:deepseek/deepseek-v4.1-flash"
post_model = "openai:deepseek/deepseek-v4.1-flash"
fallback_models = ["openai:qwen-max"]
```

- 收尾模型失败时依次退回主模型和备用模型，所以给收尾配便宜模型不会让报告整理失败。相关追问例外：只试收尾模型，失败就用按报告字段拼出来的追问，不再多等。
- 网页「设置 → 模型分层」能直接改这几项（写到用户级 `config.toml`），留空时输入框里会显示实际会用哪个模型。
- 这几项通过环境变量生效：已经设置了对应环境变量时以环境变量为准，网页里显示为锁定。
- 每次调用用的是哪个模型，可以在网页「执行记录」里逐条看到。
