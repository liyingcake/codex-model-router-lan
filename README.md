# Codex Router Console 1.2.1 LAN

这是从 `codex-model-router1.1` 演进出的联网整合版，保留原有模型路由
和 Codex 兼容逻辑，并采用不容易冲突的新端口：

- 核心路由器与本机 WebUI：`127.0.0.2:8920`
- LAN 网关：`0.0.0.0:8895`
- LAN 网关上游：`http://127.0.0.2:8920`
- UDP 局域网发现：`8896`
- 核心启动后自动拉起受控 LAN 网关，默认启停状态由主 WebUI 管理
- 外连 WebUI 默认只读，用 `sk-cx-…` API Key 登录；可切换完整控制或关闭
- 默认要求 API Key，也可显式切换 `auth none` 免鉴权
- 外连会话与推理凭据分离：WebUI Cookie 不能直接调用 `/v1/*`

完整操作和安全边界见 [LAN_ACCESS.md](./LAN_ACCESS.md)。

## 对外身份与发布版本

Codex 等外部应用看到的 provider 身份固定为：

```text
provider ID:   codex_router_console
display name:  Codex Router Console
catalog hash:  codex-model-router
```

这三个值保存在 `router-identity.json`，不得随 WebUI、核心或 LAN 网关的
版本变化。`1.2.1` 以及后续版本只用于 WebUI 徽章、健康接口、包版本和
日志。启用全局路由器时先生成备份，再读取身份文件写入 Codex 配置；
验证失败会自动回滚。

1.2.1 默认监听 `127.0.0.2:8920`。使用另一个回环地址是为了与正在承载旧
Codex 会话的 `127.0.0.1:8920` 并行升级，不停止旧进程；它仍是仅本机
可访问的 loopback，不占用旧路由器的 `8891`、`8892`。

完整启动、切换和回退说明见 [STARTUP.md](./STARTUP.md)。

## 功能

- OpenAI Responses、Chat Completions、Anthropic Messages 路由，以及「自动自适应」
  供应商协议：同一供应商同时接受 `/v1/responses`、`/v1/chat/completions`
  与 `/v1/messages`，按客户端请求入口转发到上游同名端点（不做协议互转，
  上游需支持对应端点）；Anthropic Messages 支持 `x-api-key` 认证与
  `anthropic-version` / `anthropic-beta` 请求头
- 本地 Qwen Responses 兼容层：活跃 goal 回合自动把真实的
  `goals.get_goal/update_goal` schema 以命名空间形式交给 Basalt；
  把特殊 `tool_search` 转成 Qwen 可调用的普通函数并把返回事件还原为
  Codex 原生 `tool_search_call`；发送前转换 `tool_search_call/output`
  历史、剔除不支持的 `agent_message`，避免跨模型切换或自消息污染线程
- 图片生成 `/v1/images/generations`、multipart 图片编辑
  `/v1/images/edits` 和 Responses `image_generation` 工具透传
- WebUI 管理控制台
- 主 WebUI 内置局域网联网面板：启动、停止、重启、自动启动、鉴权模式、
  外连 WebUI 权限和 API Key 管理
- 外连 WebUI 登录会话、只读模式和完整控制模式
- 实时日志终端
- 请求、Token、流量、成功率与延迟统计
- 自定义供应商、Base URL、API Key 和认证方式
- 模型自动发现与手动添加
- 单模型连接测试
- `models.router.json` 自动同步
- 新模型默认：1M（1,048,576 tokens）上下文、输入文本+图片、思考等级 none / low / high / xhigh / max（默认 high）；WebUI 用橙色下划线标识「1M 模式」「600K 模式」「512K 模式」；本机 Qwen4/SC117 实际按 600K（614400）配置
- 局域网联网入口可选择向外连 WebUI「路由链路」展示哪些路由（逐条多选、全选、全不选、反选；默认全选并包含以后新增路由）；仅影响外连 WebUI 展示，不影响本机控制台、推理 API 与模型目录
- 无第三方 npm 依赖
- 接入设备识别与外连凭据标签
- 每台设备的请求数、输入/输出/缓存 Token、缓存命中率、提供商和模型分布
- 总请求日志、分设备请求日志并行持久化；可关闭分设备日志而保留累计统计

## 快速启动

```text
open-console.cmd
```

它会自动启动后台路由器并打开 WebUI：

```text
http://127.0.0.2:8920/
```

## 测试

```powershell
npm test
```

## 目录

```text
public/   WebUI
src/      配置、目录、统计、事件和 HTTP 服务
data/     持久化配置和用量日志
tests/    自动测试
```
