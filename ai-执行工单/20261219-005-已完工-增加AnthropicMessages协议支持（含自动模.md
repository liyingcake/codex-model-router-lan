# 20261219-005 增加 Anthropic Messages 协议支持（含自动模式）

| 项目 | 值 |
|---|---|
| 编号 | 20261219-005 |
| 状态 | **已完工** |
| 类型 / 优先级 | task / P2 |
| 项目 | codex-model-router1.2-lan |
| 标签 | protocol, anthropic, messages, auto, provider, webui |
| 创建 | 2026-12-19 18:21 |
| 开始 | 2026-12-19 18:22 |
| 结束 | 2026-12-19 18:24 |
| 耗时 | 2m36s |
| 消耗 | 输入 21.2k / 输出 28.1k / 缓存读 12.14M / 合计 12.19M（39 次调用） |
| 接替 | [20261219-004](./20261219-004-已完工-协议第三项自动自适应（按请求入口.md) |

## 做什么

新增 Anthropic Messages（AM）协议：协议下拉增加 Anthropic Messages (/v1/messages)；支持 POST /v1/messages → 上游 /messages 的同协议透传；auto 模式也按入口支持 /v1/messages；认证新增 x-api-key（Anthropic）并透传 anthropic-version/beta；连接测试与 LAN 网关同步支持；文档更新。

## 文件范围

- `src/server.mjs`
- `src/config-store.mjs`
- `src/secret-resolver.mjs`
- `src/response-utils.mjs`
- `src/lan-gateway.mjs`
- `public/index.html`
- `public/app.js`
- `tests/router.test.mjs`
- `tests/lan-gateway.test.mjs`
- `README.md`
- `STARTUP.md`
- `LAN_ACCESS.md`

## 准备计划

- **成功标准**：1) 协议下拉第 3 项为 Anthropic Messages (/v1/messages)，auto 仍为最后一项，原两项保留；2) apiFormat=anthropic 持久化，POST /v1/messages 以同一 Anthropic 协议转发到 baseUrl+/messages，model 替换为 upstreamId，其余字段不改写；固定协议对错误入口仍 409（含 Anthropic 专属文案）；3) apiFormat=auto 时 /v1/responses、/v1/chat/completions、/v1/messages 三个入口分别转发到上游 /responses、/chat/completions、/messages；4) authType=x-api-key 发送 x-api-key 头；anthropic-version 缺省补 2023-06-01；anthropic-beta 透传；5) Anthropic 非流式/流式 usage（含 cache_read/cache_creation）在统计中正确归并；6) auto 连接测试顺序 responses→chat→anthropic，可在仅支持 messages 的上游上回退成功；7) LAN 网关放行 POST /v1/messages 且不泄露 LAN 的 x-api-key；8) npm test 全通过，重启后 live 验证通过。
- **约束**：不改动现有供应商的 apiFormat/authType；不做三种协议之间的转换；保持 Responses/Chat 原有行为与错误文案；不把 client 的 x-api-key（LAN 凭据）转发给上游；不改 data/ 中的真实配置；先备份后编辑。
- **假设**：AM 即 Anthropic Messages API，入口 /v1/messages、上游 /messages；baseUrl 与原协议相同地拼接（通常以 /v1 结尾）；anthropic 内部值用 anthropic；x-api-key 作为新增的认证方式选择；自动模式的模型测试顺序在原两种之后追加 anthropic。
- **风险**：漏掉 LAN 网关路由或请求头白名单导致经网关不可用；Anthropic SSE usage 的 message_start/message_delta 分片归并错误；错误信息仍把 anthropic 说成 Responses；x-api-key 凭据被转发。缓解：在路由白名单/CORS/请求头/usage 解析/测试全部覆盖并做 live 验证。
- **步骤**：1 备份改动文件并创建工单 ; 2 config-store + secret-resolver 增加 anthropic 与 x-api-key ; 3 server 增加 /v1/messages 路由/格式映射/错误文案/头默认值/连接测试 ; 4 response-utils 适配 Anthropic usage（缓存与流式合并） ; 5 LAN 网关放行 /v1/messages，WebUI/文档更新 ; 6 扩充 router 与 lan-gateway 测试并 npm test ; 7 重启路由器并 live 验证 /v1/messages 与 auto 三入口，清理临时供应商
- **验证方式**：node --check 改动脚本；npm test 全通过；重启后 / 含 Anthropic Messages 选项；临时 mock 实测 POST /v1/messages 转发上游 /v1/messages 且带头 x-api-key、anthropic-version、anthropic-beta；auto 三入口、模型测试回退与清理；LAN 网关测试通过

## 结果

已新增 Anthropic Messages（AM）协议支持：协议下拉新增 Anthropic Messages (/v1/messages) 选项并保留原两项与 auto；新增 POST /v1/messages 入口，固定 anthropic 供应商按同协议转发到上游 /messages（model→upstreamId，其余字段不改写），对错误入口返回 409 Anthropic 专属文案；auto 现按入口支持 /v1/responses、/v1/chat/completions、/v1/messages；新增 x-api-key（Anthropic）认证，透传 anthropic-version/anthropic-beta 并在缺省时补 2023-06-01；Anthropic usage 支持 cache_read/cache_creation 及 SSE message_start/message_delta 合并；连接测试顺序改为 responses→chat→anthropic；LAN 网关放行 /v1/messages；WebUI 徽章、CORS、文档同步更新。npm test 42 pass；重启后 live 验证通过（含 LAN 网关）。临时供应商已清理，用户现有供应商配置未改（qwen4 用户已自行设为 auto）。

## 文件元信息

> 开工与关闭时对文件取 size / mtime，用于核对「到底改了什么」。

| 文件 | 开工时 | 关闭时 | 变化 |
|---|---|---|---|
| `src/server.mjs` | 45.6k / 12-19 18:14 | 47.0k / 12-19 18:23 | 已修改 |
| `src/config-store.mjs` | 14.3k / 12-19 18:13 | 14.3k / 12-19 18:22 | 已修改 |
| `src/secret-resolver.mjs` | 1.6k / 12-13 23:45 | 1.7k / 12-19 18:22 | 已修改 |
| `src/response-utils.mjs` | 4.6k / 12-13 23:13 | 5.6k / 12-19 18:22 | 已修改 |
| `src/lan-gateway.mjs` | 16.2k / 12-17 21:27 | 16.2k / 12-19 18:22 | 已修改 |
| `public/index.html` | 18.6k / 12-19 18:14 | 18.8k / 12-19 18:22 | 已修改 |
| `public/app.js` | 40.3k / 12-19 18:14 | 40.5k / 12-19 18:22 | 已修改 |
| `tests/router.test.mjs` | 46.7k / 12-19 18:16 | 55.8k / 12-19 18:23 | 已修改 |
| `tests/lan-gateway.test.mjs` | 15.0k / 12-19 17:25 | 16.1k / 12-19 18:23 | 已修改 |
| `README.md` | 4.0k / 12-19 18:14 | 4.2k / 12-19 18:22 | 已修改 |
| `STARTUP.md` | 8.9k / 12-19 18:14 | 9.3k / 12-19 18:22 | 已修改 |
| `LAN_ACCESS.md` | 11.7k / 12-19 17:25 | 11.7k / 12-19 18:22 | 已修改 |

## 时间线

| 时间 | 事件 | 内容 |
|---|---|---|
| 12-19 18:21 | 建档 | 增加 Anthropic Messages 协议支持（含自动模式） |
| 12-19 18:22 | 准备 | 新增 Anthropic Messages（AM）协议：协议下拉增加 Anthropic Messages (/v1/messages)；支持 POST /v1/messages → 上游 /messages 的同协议透传；auto 模式也按入口支持 /v1/messages；认证新增 x-api-key（Anthro… |
| 12-19 18:22 | 开工 | 开始执行 |
| 12-19 18:24 | 出错 | live 验证脚本所有功能断言通过并已清理临时供应商，但收尾断言失败：脚本硬编码预期 qwen4.apiFormat==='chat'，实际为 'auto'。工作期间用户已自行把 qwen4 协议切换为 auto；脚本并未修改 qwen4，也没有改回它。 |
| 12-19 18:24 | 修复 | live 验证脚本改为在开始前抓取 /api/state 的 qwen4（apiFormat/authType）与供应商数量快照，结束时只断言与快照一致，不再硬编码用户可变的配置值。 |
| 12-19 18:24 | 记录 | 重启后观察到 qwen4 当前配置为 apiFormat=auto / authType=bearer（用户自行切换），验证脚本按快照对比未改回。 |
| 12-19 18:24 | 验证 | npm test 42 pass / 0 fail（新增 Anthropic 透传/x-api-key/头、auto 第三格式回退、Anthropic SSE usage 合并、LAN 网关 /v1/messages；原 38 个保持通过）。重启后实测：/ 页面 option 顺序 responses→chat→ant… |
| 12-19 18:24 | 送审 | 完成待审 |
| 12-19 18:24 | 完工 | 已新增 Anthropic Messages（AM）协议支持：协议下拉新增 Anthropic Messages (/v1/messages) 选项并保留原两项与 auto；新增 POST /v1/messages 入口，固定 anthropic 供应商按同协议转发到上游 /messages（model→upstrea… |
