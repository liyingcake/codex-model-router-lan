# Codex Router Console 1.2 LAN

## 当前隔离方式

```text
C:\Users\cake\Documents\ai考题\codex-model-router     原路由器，端口 8891
C:\Users\cake\Documents\ai考题\codex-model-router1.1 并行控制台版，端口 8920
```

1.1 版不会自动修改当前 Codex 全局配置，也不会修改 CC Switch 数据库。

## URL

```text
WebUI:   http://127.0.0.2:8920/
API:     http://127.0.0.2:8920/v1
Health:  http://127.0.0.2:8920/healthz
```

## 一键打开控制台

最方便的运行方式：

```text
C:\Users\cake\Documents\ai考题\codex-model-router1.1\open-console.cmd
```

它会自动：

1. 检查 `8920` 是否已有 Router Console 1.1。
2. 未运行时在后台启动。
3. 等待健康检查通过。
4. 检查 Qwen `8890` 是否在线。
5. 自动用默认浏览器打开 `http://127.0.0.2:8920/`。

桌面快捷方式：

```text
Codex Router Console.lnk
```

## 启动顺序

### 1. 启动本地 Qwen4

打开 Qwen4 Control，启动需要的 Basalt 档位。

确认：

```powershell
Invoke-WebRequest http://127.0.0.1:8890/v1/models -UseBasicParsing
```

### 2. 启动 Console Router

后台启动：

```text
C:\Users\cake\Documents\ai考题\codex-model-router1.1\start-router-background.cmd
```

或前台启动并查看完整日志：

```text
C:\Users\cake\Documents\ai考题\codex-model-router1.1\start-router.cmd
```

健康检查：

```powershell
Invoke-RestMethod http://127.0.0.2:8920/healthz
```

启动脚本会自动读取 Windows 系统代理并注入 `ROUTER_PROXY_URL`。Node
路由器因此可以访问需要代理的 `api.openai.com` 等地址；本地 `127.0.0.1`
供应商始终绕过代理直连。

如果不想使用启动脚本，也可以手动设置：

```powershell
$env:ROUTER_PROXY_URL = "http://127.0.0.1:8800"
node router.mjs
```

`healthz` 中的 `settings.upstreamProxyConfigured` 可用于确认代理已加载。

### 3. 打开控制台

```text
http://127.0.0.2:8920/
```

## 数据文件

```text
codex-model-router1.1\data\config.json   提供商、模型和 API Key 持久化
codex-model-router1.1\data\config.json.prev 最近一次配置写入前的备份
codex-model-router1.1\data\usage.jsonl   请求、Token 和流量历史
codex-model-router1.1\models.router.json 自动生成的 Codex 模型目录
codex-model-router1.1\router.stdout.log  后台进程标准日志
codex-model-router1.1\router.stderr.log  后台进程错误日志
```

`config.json` 可能包含第三方 API Key，不要上传或公开分享。

## 控制器功能

- 查看服务状态、运行时间和三个默认模型。
- 今日/累计请求数、成功率、输入/输出/总 Token。
- 请求与响应流量、平均延迟。
- 最近请求表。
- SSE 实时日志终端，支持暂停和清屏。
- 添加、编辑、删除供应商。
- 保存 Base URL、协议（Responses / Chat Completions / Anthropic Messages / 自动自适应）、认证方式和 API Key。
- 自动发现供应商 `/models`。
- 手动添加模型、Codex 路由 ID、上游模型 ID、上下文和图片能力。
- 对单个模型执行基础连接测试。
- 修改配置后自动重写 `models.router.json`。

## 自定义供应商

点击「＋ 添加供应商」：

```text
供应商 ID：自定义字母、数字、点、下划线或连字符
Base URL：https://api.example.com/v1
协议：OpenAI Responses、Chat Completions、Anthropic Messages (/v1/messages) 或 自动自适应（按请求入口）
认证：Bearer API Key、Authorization 原值、x-api-key（Anthropic）或无认证
API Key：只提交给本机控制面保存
```

保存后点击「发现模型」或「＋ 添加模型」。

## 图片生成与编辑

路由器支持三种图片请求路径：

```text
POST /v1/images/generations
POST /v1/images/edits
POST /v1/responses  （tools 中使用 image_generation）
```

在模型编辑器中可以分别启用：

```text
chat
image_generation
image_edit
responses_image_tool
```

请求只会转发给声明了对应能力的模型。

### 图片生成

```powershell
$body = @{
  model = "codex/gpt-image-2.6-flare"
  prompt = "A minimal red circle on a white background."
  size = "1024x1024"
  quality = "low"
  n = 1
} | ConvertTo-Json

Invoke-RestMethod http://127.0.0.2:8920/v1/images/generations `
  -Method Post -ContentType "application/json" -Body $body
```

### 图片编辑

`/v1/images/edits` 使用 `multipart/form-data`，最大上传请求为 100 MB。
路由器只替换 `model` 字段，图片和其余表单字段按原字节透传：

```powershell
curl.exe -X POST http://127.0.0.2:8920/v1/images/edits `
  -F "model=codex/gpt-image-2.6-flare" `
  -F "prompt=Make the background blue." `
  -F "image=@input.png;type=image/png"
```

### Responses 图片工具

```json
{
  "model": "codex/gpt-6.3-astra",
  "input": "Draw a flat red circle on white.",
  "tools": [
    {
      "type": "image_generation",
      "quality": "low",
      "size": "1024x1024"
    }
  ]
}
```

该请求会原样转发到 Responses 供应商。

当前状态：

- 已添加官方 `codex/gpt-image-2.6-flare` 与
  `codex/gpt-image-2.6-sunburst`。
- 官方 OpenAI Key 请求两张图片接口及 Responses 图片工具时返回 429
  `credit_balance_exhausted`，需要为 OpenAI 账号充值后才能真实出图。
- WildAI 虽列出 `gpt-image-2.6-flare`，但 `/v1/images/generations`
  返回 404，Responses 图片工具返回中继失败，因此该模型已暂时禁用。
- 路由和 multipart 转发的成功路径通过自动模拟上游测试；真实云端成功
  出图仍需一个余额正常且支持图片接口的供应商。

### Codex 兼容性

- `Responses` 模型可用于 Codex，`/v1/responses` 直接透传。
- `Chat Completions` 模型可用于 `/v1/chat/completions` 客户端和基础测试。
- `Anthropic Messages` 模型可用于 `/v1/messages` 客户端（如 Claude Code）；
  请求按同协议转发到上游 `/messages`，可用 `x-api-key` 认证并透传
  `anthropic-version` / `anthropic-beta`（未带版本时默认 `2023-06-01`）。
- `自动自适应` 供应商同时接受 `/v1/responses`、`/v1/chat/completions` 与
  `/v1/messages`：客户端用哪个入口，就按同一种协议转发到上游对应端点
  （`/responses`、`/chat/completions` 或 `/messages`）。上游需要支持对应端点；
  路由器不做三种协议之间的转换。
- 1.1 暂不把 Chat Completions 协议转换成 Codex 所需的 Responses 协议。
- 因此希望模型出现在 Codex 中时，供应商应提供 Responses 兼容接口。

### 思维等级

当前 Codex 客户端认识的枚举宽度包括：

```text
none, minimal, low, medium, high, xhigh, max, ultra
```

但本机当前 GPT-6 官方目录实际声明的是：

```text
大部分 GPT-6：low, medium, high, xhigh, max, ultra
GPT-6 Luna：low, medium, high, xhigh, max
```

不存在统一的“所有 GPT 都一样”规则，必须按模型和供应商实际支持情况填写。

WildAI 实测：

```text
gpt-6.3-astra：low, medium, high, xhigh, max 可用
gpt-6.1-sol：low, medium, high, xhigh, max 可用
ultra：WildAI 中继拒绝
none / minimal：当前 GPT-6 目录未声明
```

在“编辑模型”中多选“可用思维等级”，再选择“默认思维等级”。保存后
`models.router.json` 会同步更新。

## 修改模型后的 Codex 刷新

Codex 只在启动时读取模型目录：

1. 在控制台保存供应商或模型。
2. 确认 `http://127.0.0.2:8920/v1/models` 已返回新模型。
3. 如果 Codex 正在使用 8920，彻底退出并重新打开 Codex。
4. 新开对话。

已有对话仍绑定创建时的 provider，不能中途迁移。

## 切换到 1.1 Console Router

当前 Codex 仍使用原 8891，因此切换前一定要保留现有配置备份。

确认 8920 健康后双击：

```text
C:\Users\cake\Documents\ai考题\codex-model-router1.1\enable-global-router.cmd
```

脚本会：

1. 备份当前 `%USERPROFILE%\.codex\config.toml`。
2. 把 provider 改为 `codex_router_console`。
3. 把 Base URL 指向 `http://127.0.0.2:8920/v1`。
4. 把模型目录指向 1.1 的 `models.router.json`。
5. 用 `codex debug models` 验证三个模型。
6. 验证失败时自动回滚。

然后彻底退出并重开 Codex。

## 回退

双击：

```text
C:\Users\cake\Documents\ai考题\codex-model-router1.1\disable-global-router.cmd
```

它使用 1.1 独立的备份指针，不会覆盖原 8891 路由器的回退记录。

## 停止

```text
C:\Users\cake\Documents\ai考题\codex-model-router1.1\stop-router.cmd
```

停止脚本只会终止已在 `/healthz` 确认版本为 `1.2.1` 的 Node 进程。

## 测试

```powershell
cd C:\Users\cake\Documents\ai考题\codex-model-router1.1
npm test
```

测试覆盖：

- WebUI 和状态 API
- 三个默认模型目录
- DeepSeek/Qwen 分流
- API Key 隔离
- 自定义供应商和模型持久化
- 模型发现
- 单模型连接测试
- Token、流量和延迟统计
- SSE 流式 usage 解析
- 未知模型错误

## 注意

- 保持控制台 Node 进程运行；关闭后 Codex 对 8920 的请求会失败。
- 修改供应商 API Key 时，编辑框留空表示保留原 Key。
- 配置导出是脱敏的，不包含 API Key。
- 所有服务仅监听 `127.0.0.1`。
