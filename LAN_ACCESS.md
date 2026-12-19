# Codex Router LAN 接入

## 设计

```text
本机 Codex ───────────────→ 127.0.0.2:8920  核心路由器、兼容层与主 WebUI
                                      ↑
第二台电脑 → Wi-Fi → :8895 LAN 网关与登录态外连 WebUI ─┘
```

本目录从 `codex-model-router1.1` 复制后继续开发。核心版本为 `1.2.1`，
默认端口改为 `8920`，与原版 `8892` 隔离。

LAN 网关是一个独立进程，默认设置：

- 监听：`0.0.0.0:8895`
- 上游：`http://127.0.0.2:8920`
- 鉴权：`required`
- 发现：UDP `0.0.0.0:8896`
- 随核心自动启动：开启
- 外连 WebUI：开启，默认只读
- 配置文件：`data/lan-gateway.json`
- 模型目录：本版核心生成的 `models.router.json`

LAN 网关只实现以下路由：

```text
GET  /v1/models
POST /v1/responses
POST /v1/chat/completions
POST /v1/messages
POST /v1/images/generations
POST /v1/images/edits
GET  /lan/models.json
GET  /lan/healthz
POST /lan/session
GET  /lan/session
POST /lan/logout
GET  /、/app.js、/style.css
GET  /api/*（登录后的外连 WebUI，默认仅只读路由）
其他 /api/*（仅在完整控制模式下）
```

未登录访问 `/` 只显示登录页。API Key 验证成功后获得 HttpOnly、
SameSite=Strict 的浏览器会话 Cookie。默认只读模式允许查看主 WebUI、
用量、日志、模型和联网状态，但拒绝控制操作；完整控制模式允许通过外连
WebUI 修改供应商、模型和联网设置。`/healthz` 不直接穿过网关；
`/lan/healthz` 只返回网关在线、鉴权和 WebUI 模式，不返回供应商、
用量或日志。推理请求体与 SSE 响应直接流式转发。

## 启动

核心启动后会自动启动受控 LAN 网关。可先确认核心在线：

```powershell
Invoke-RestMethod http://127.0.0.2:8920/healthz
```

主 WebUI `http://127.0.0.2:8920/` 的“局域网联网入口”面板负责：

- 显示联网运行状态、受控 PID、Wi-Fi 外连地址与推理 API；
- 启动、停止、重启网关；
- 是否随核心自动启动；
- 选择必须鉴权或免鉴权；
- 选择外连 WebUI 关闭、只读或完整控制；
- 选择向局域网入口展示的路由链路：逐条复选框，支持全选 / 全不选 / 反选，默认全选；配置保存在 `webui.visibleRouteIds`（`null` 表示全部并包含以后新增路由，数组表示仅展示所选，可为空）。仅影响通过 LAN 网关打开的外连 WebUI「路由链路」展示，本机控制台、推理 API、`/api/state` 原始数据与模型目录不受影响；外连只读模式下该设置隐藏，随“保存联网设置”一起保存并热生效；
- 创建和撤销 `sk-cx-…` 外连 Key。

命令行检查：

```powershell
Invoke-RestMethod http://127.0.0.1:8895/lan/healthz
Invoke-RestMethod http://127.0.0.2:8920/api/lan/status
```

独立脚本仍可用于排障：

```powershell
.\start-lan-gateway-background.cmd
.\stop-lan-gateway.cmd
node .\lan-gateway.mjs
```

从主 WebUI 停止 LAN 网关不会停止 `8920` 核心；执行
`stop-router.cmd` 会同时停止核心及其受控 LAN 网关。

## API Key 与鉴权

默认 `required` 模式要求以下任一请求头：

```http
Authorization: Bearer sk-cx-...
x-api-key: sk-cx-...
api-key: sk-cx-...
```

Codex 使用 `experimental_bearer_token`，实际发送的是第一种
`Authorization: Bearer`。配置中只保存 Key 的 SHA-256 哈希和脱敏前后缀，
不保存明文。网关使用定时安全比较，客户端 Key 不会转发给核心路由器或
模型供应商。

管理命令：

```powershell
.\lan-cli.cmd status
.\lan-cli.cmd list
.\lan-cli.cmd create laptop2 --secret-file .\my-lan-key.txt
.\lan-cli.cmd revoke key-xxxxxxxxxxxx
```

`create` 不写 `--secret-file` 时只显示一次完整 Key；指定文件时完整 Key
只保存在该文件。不要覆盖已有文件，除非明确使用 `--force`。Key 格式类似
`sk-cx-...`，前缀固定，后面的 256 位随机内容不可预测。

运行中的网关会检测配置变化，新增或撤销 Key 不需要重启网关。

### 可选免鉴权

```powershell
.\lan-cli.cmd auth none
```

切换后，同一局域网内能访问 TCP `8895` 的设备无需 Key，即可调用
`/v1/*` 并打开外连 WebUI。外连 WebUI 仍受“只读/完整控制”选项约束；
默认只读，不会允许修改。若切换到完整控制，则任何能访问该端口的设备
都能管理路由器。改回鉴权：

```powershell
.\lan-cli.cmd auth required
```

两种模式都热生效，不需要重启 Codex。

## 设备统计与并行日志

1.2.1 由 LAN 网关在鉴权成功后生成可信设备上下文，并只通过回环连接传给
核心。客户端自行伪造的设备请求头会先被网关剔除。设备按独立 API Key
统计，名称取 Key 的标签，因此建议每台手机或电脑使用不同 Key；免鉴权
访问按 IP 与 User-Agent 区分访客设备。

主 WebUI 的“接入设备与用量”显示：

- 首次/最近访问时间、最近 IP、凭据脱敏标签、浏览器标识；
- 累计请求、成功、错误、输入/输出/总 Token；
- 缓存命中 Token 与命中率，计算方式为 `cachedTokens / inputTokens`；
- 分别按供应商、模型统计的请求数和 Token；
- 总请求日志和设备请求日志并排显示，可按设备筛选。

持久化文件均位于本版 `data/`：

```text
usage.jsonl          总请求日志与总用量
devices.json         各设备累计统计、IP、UA、提供商和模型分布
device-usage.jsonl   分设备详细请求日志
```

主 WebUI 的“分设备日志”选项默认开启。切换为“只记总日志”后：

- 新请求仍写入 `usage.jsonl`，但条目不带设备字段；
- `device-usage.jsonl` 不再追加新条目；
- 设备仍更新请求数、Token、缓存率与提供商/模型累计；
- 关闭前已有的设备详细日志保留，不做静默删除。

此开关热生效，不需要重启核心、网关或 Codex。

## Windows 防火墙

当前 Wi-Fi 是公用网络。请用管理员 PowerShell 运行一次：

```powershell
.\configure-lan-firewall.ps1
```

它只新增两条限定到本地子网的入站规则：

```text
TCP 8895 -> 仅 LAN 网关进程
UDP 8896 -> 仅 LAN 发现进程
```

不会为本地核心开放 TCP `8920`。如果现有 Windows 防火墙规则已允许
`node.exe`，网关可以启动后立即访问；仍然建议运行该脚本，使端口范围
明确。系统管理员权限不足时脚本不会生效。

脚本只新增上述两条窄规则，不会删除机器上原有的宽泛规则。本机当前已有
`C:\Program Files\nodejs\node.exe` 在 Private/Public 上允许任意 TCP/UDP
入站的旧规则，因此本次网关在未新增规则时已经可达。若要真正收紧防火墙
攻击面，需要管理员结合其他 Node 服务审查旧规则后再调整；不要仅为了
8895 网关直接删除，以免中断其他程序。

## 第二台电脑发现与接入

把 `lan-discover.ps1` 复制到同一 Wi-Fi 下的另一台 Windows 电脑后执行：

```powershell
.\lan-discover.ps1
.\lan-discover.ps1 -Json
```

它向 UDP `8896` 发送 `CODEX_ROUTER_DISCOVER_V1`，网关根据发送方所在
子网返回本机在该子网的地址、`baseUrl`、目录地址和是否需要鉴权。脚本
默认优先保留与第二台电脑无线网卡同子网的结果；需要查看所有虚拟网卡
结果时增加 `-AllAddresses`。例如：

```text
Base URL:    http://192.168.1.84:8895/v1
Catalog URL: http://192.168.1.84:8895/lan/models.json
```

这是本项目自带的简单 UDP 发现协议，不是 mDNS。Codex 本身不会自动发现
模型供应商；发现脚本用于取得地址，最终仍需写入第二台电脑的 Codex
配置。若路由器隔离客户端、无线中继屏蔽广播或防火墙阻止 UDP，可跳过
发现并直接使用主机当前的 Wi-Fi IPv4 地址。

获取地址后，在第二台电脑下载 Codex 所需的模型目录：

```powershell
$token = (Get-Content .\my-lan-key.txt -Raw).Trim()
Invoke-WebRequest `
  -Uri "http://192.168.1.84:8895/lan/models.json" `
  -Headers @{ Authorization = "Bearer $token" } `
  -OutFile "$env:USERPROFILE\.codex\router-models.json"
```

然后参考 `remote-codex-config.example.toml` 修改第二台电脑的
`%USERPROFILE%\.codex\config.toml`：

- `base_url` 使用发现到的地址加 `/v1`；
- `model_catalog_json` 指向刚下载的本地目录文件；
- `experimental_bearer_token` 填入刚创建的 LAN Key；
- `requires_openai_auth = false`、`wire_api = "responses"`。

保存后彻底退出并重新打开第二台电脑的 Codex，新建对话。远端 Codex
只持有 LAN Key，不持有 DeepSeek、OpenAI、WildAI 等上游 Key。

外连浏览器直接打开发现结果中的根地址，例如：

```text
http://192.168.1.84:8895/
```

输入同一把 LAN Key 登录。默认只读模式会隐藏供应商和模型管理按钮，
顶部显示“外连 WebUI · 只读模式”和退出按钮。密码输入框只在登录时提交，
不会写入 URL 或日志；会话默认 12 小时，核心重启或 Key 撤销后失效。

`/lan/models.json` 直接提供本版核心生成的 `models.router.json`（不再指向
旧的 1.1 目录）；新增路由默认使用 1048576（1M）上下文、允许文本+图片输入
（`text`、`image`）、思考等级为 none / low / high / xhigh / max（默认 high）；
已有路由保留各自的显式配置。WebUI 用橙色
下划线标识「1M 模式」「600K 模式」「512K 模式」。本机 Qwen4 当前是 SC117
Balanced-v3，实际以 600K（614400 tokens）运行，因此
`qwen4-35b-a3b-basalt` 的 `context_window`/`max_context_window` 为 `614400`，
`auto_compact_token_limit` 为 `552960`（90%），其余启用路由为 `1048576`。
本机以后增删模型或修改上下文、思维等级后，需要让第二台电脑重新下载
`/lan/models.json` 并重启 Codex。仅修改供应商上游 URL 或 Key 时，只要模型
名称不变，远端目录无需更新。

## 安全边界

- 网关仍使用 HTTP；与 Key 配合可以阻止无凭据调用，但同网段抓包者可能
  看到明文 Key。当前方案面向可信家庭/办公 Wi-Fi；不可信 Wi-Fi 应改用
  VPN、Tailscale 或带 TLS 的入口。
- 任何持有有效 LAN Key 的设备都能登录外连 WebUI。默认只读模式可查看
  状态、模型、用量和日志，但不能修改；切换“完整控制”后，同一把 Key
  也可修改供应商和模型。把外连 Key 当作管理员密码保管。
- 上游供应商 API Key 仍只保存在主机，不会通过状态、导出或外连登录返回。
- `auth none` 会把模型额度和按当前权限配置的外连 WebUI 开放给所有能访问
  该端口的同网段设备，只在明确需要免鉴权接入时使用。
- 发现响应不含 Key、模型列表、供应商名称或用量。UDP 请求没有放大效果：
  单个短请求只换回一个较小的单播 JSON。
- 密钥文件 `data/lan-gateway.json` 仅含哈希；通过 `--secret-file` 保存的
  明文 Key 应像密码一样保管。

## 稳定的 Codex provider 身份

外连 WebUI 和主 WebUI 可以显示发布版本，但 Codex provider 名称不能包含
版本。本版使用 `router-identity.json` 作为唯一身份源：

```text
codex_router_console → Codex Router Console
```

以后发布新版本时只修改包版本和 WebUI 徽章，不修改 provider ID、provider
显示名、模型 slug 或目录回退哈希。Codex Desktop 需要完整退出并重开后
才会读取更新后的 provider 名称。
