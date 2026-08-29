# pi-status-beacon · extension

pi coding agent 的状态服务扩展:采集 pi 会话的实时状态(模型、工具调用、tokens、费用、context 用量等),在 PC 端渲染成 960×540 的 16 级灰度仪表盘,并通过 WebSocket 对外发布。

**任何能连 WebSocket 的项目都能接入获取状态**——手机 App、桌面小工具、网页或其他设备固件,只要能开一个 WS 连接即可订阅。官方配套的墨水屏固件在独立仓库:[pi-status-beacon-papers3](https://github.com/klren0312/pi-status-beacon-papers3)(硬件侧)。

本仓库只包含 PC/pi 侧插件,不依赖硬件——没有显示设备也能运行,通过 `/health`、`preview.png` 或任意 WS 客户端消费状态。

## 工作方式

```
pi 事件 ──→ 状态采集(index.ts)──→ 渲染(src/render.ts)
                                    │
              ws://0.0.0.0:8787/ws ←┴── 双格式推送(全局节流,默认 ≥5s)
                  ├─ frame 模式:二进制灰度帧(P3S1 分块协议),面向带屏设备
                  └─ json 模式 :紧凑 JSON 状态消息,任意平台几十行代码即可渲染
```

- **事件采集**:监听 `session_start` / `message_end` / `tool_execution_*` / `agent_settled` 等 pi 扩展事件
- **PC 端渲染**:`@napi-rs/canvas` 绘制整屏帧(支持中文),同时导出 PNG 供调试
- **推送调度**:状态变化触发 + 节流合并;frame/json 客户端统一调度,内容未变不发送

## 安装

作为 pi 扩展目录安装:

```bash
# 全局(所有项目生效)
mkdir -p "$USERPROFILE/.pi/agent/extensions"
cp -r . "$USERPROFILE/.pi/agent/extensions/pi-status-beacon"
cd "$USERPROFILE/.pi/agent/extensions/pi-status-beacon"
npm install --omit=dev
```

或只放进某个项目:`<project>/.pi/extensions/pi-status-beacon/`。

作为 pi 包安装(npm 发布后):

```bash
pi install npm:pi-status-beacon
```

## 配置

可选 `config.json`(放在本目录):

```json
{
  "enabled": true,
  "port": 8787,
  "host": "0.0.0.0",
  "minIntervalMs": 5000,
  "fontFile": "C:\\Windows\\Fonts\\msyh.ttc"
}
```

环境变量覆盖:`PAPERS3_PORT` / `PAPERS3_HOST` / `PAPERS3_MIN_INTERVAL_MS` / `PAPERS3_FONT` / `PAPERS3_DISABLE=1`。字段含义见 `src/config.ts`。

字体用于 PC 端渲染,默认自动探测微软雅黑/黑体/等线;Linux/macOS 用 `fontFile` 指定任一 TTF/TTC/OTF。

## 接入你自己的客户端

服务端就是一个普通的 WebSocket + HTTP 服务,不绑定 pi 也不绑定墨水屏:

| 端点 | 说明 |
| --- | --- |
| `ws://<IP>:8787/ws` | WebSocket 端点 |
| `GET /health` | → `{ok, clients, port}` |
| `GET /preview.png` | PC 当前渲染帧的 PNG |
| UDP `<广播>:8787` 发 `P3D1?` | 自动发现,应答 `P3D1!<WS端口>` |

客户端消息(JSON 文本):

| 发送 | 效果 |
| --- | --- |
| `{"type":"hello"}` | 连接,默认 frame 模式(收二进制帧) |
| `{"type":"hello","fmt":"json"}` | 切换 json 模式,状态变化时收到一条 JSON |
| `{"type":"mode","fmt":"frame"/"json"}` | 随时切换模式 |
| `{"type":"reqframe"}` | 立即请求一帧/一条状态 |
| `{"type":"status", ...}` | 可选回传遥测(`fw`/`rssi`/`battery`/`charging`) |

最小示例:

```js
import WebSocket from "ws";
const ws = new WebSocket("ws://192.168.1.10:8787/ws");
ws.on("open", () => ws.send(JSON.stringify({ type: "hello", fmt: "json" })));
ws.on("message", (data) => console.log(JSON.parse(data.toString())));
```

JSON 字段(`buildJsonStatus`,ASCII 化并截断):`v` 版本、`status` working/idle、`session` 会话名、`model`/`think` 模型与思考档位、`in`/`out` tokens、`cost` 费用、`ctx` context 百分比、`tps` 输出速度、`turns` 轮次、`tool` 当前工具 `{n,d}`、`act` 最近活动数组、`reply` 最新回复文本。

二进制 frame 协议细节见 `src/protocol.ts` 头部注释;JSON 字段定义见 `src/state.ts` 的 `buildJsonStatus`。

## 开发

```bash
npm install
npm run preview   # 渲染示例帧到 preview.png,并做编解码回环自检
npm test          # node src/board-sim.ts,模拟板子的 WS 全链路集成测试
```
