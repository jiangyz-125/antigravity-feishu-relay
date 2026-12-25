<div align="center">

# antigravity-feishu-relay (`agy-lark-relay`)

**在飞书 / Lark 1v1 私聊里，直接接管电脑上正在运行的 Google Antigravity 2.0 对话。**

[![CI](https://github.com/jiangyz-125/antigravity-feishu-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/jiangyz-125/antigravity-feishu-relay/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Antigravity](https://img.shields.io/badge/Antigravity-2.0%20Plugin-6E56CF)](#)

[English](./README.md) · **简体中文**

<img src="./docs/assets/demo.gif" alt="agy-lark-relay 演示" width="840" />

<sub><a href="./docs/assets/demo.mp4">原画视频 (1280×720, 30fps)</a></sub>

</div>

## 为什么做这个

- **接管真实桌面会话，不另起炉灶** — 飞书话题回复直接打进电脑上的对应对话，桌面端消息与截图同步回同一话题。
- **1v1 私聊，不用找管理员批权限** — 只需 10 项免审权限（[`docs/feishu-permissions.json`](./docs/feishu-permissions.json) 一键导入），无需建群和 `im:message.group_msg`。
- **Pin 抽屉 1:1 导航** — 桌面端置顶对话自动同步进飞书 Pin 列表，一点直达原话题。
- **实时状态与子任务** — 1 行紧凑卡片显示 `运行中`、`等子任务 (N)`、`空闲`、模型与思考强度，图文双向互通。
- **纯本地直连** — 原生 Antigravity 插件（Sidecar + Skills + Hooks），走官方 WebSocket 长连接，无中转服务器。

<table>
  <tr>
    <td align="center" width="33%"><img src="./docs/assets/card-directory.png" alt="目录卡" /><br /><sub><b>目录卡</b> · 一张卡看全部置顶与最近对话</sub></td>
    <td align="center" width="33%"><img src="./docs/assets/card-pin-jump.png" alt="Pin 抽屉 1:1 同步" /><br /><sub><b>Pin 抽屉 1:1</b> · 桌面置顶同步飞书 Pin</sub></td>
    <td align="center" width="33%"><img src="./docs/assets/card-live-thread.png" alt="活状态卡与富媒体话题" /><br /><sub><b>双向话题</b> · 子任务、代码与原生图片</sub></td>
  </tr>
</table>

## 快速开始

需要 macOS / Linux、**Node.js >= 20**、**Antigravity 2.0** 及飞书或 Lark 账号。

1. **创建机器人（2 分钟）** — 打开 [飞书](https://open.feishu.cn/app) 或 [Lark](https://open.larksuite.com/app) 开放平台 → 新建应用 → 开启 **机器人** → 批量导入 [`docs/feishu-permissions.json`](./docs/feishu-permissions.json) → **事件与回调** 选 **长连接（WebSocket）** 并添加事件 `im.message.receive_v1` + 回调 `card.action.trigger` → 发布给「仅自己可见」→ 复制 **App ID** 和 **App Secret**。
2. **安装** — Antigravity 会自动拉起内置 Sidecar（国际版 Lark 加 `--domain lark`）：
   ```bash
   git clone https://github.com/jiangyz-125/antigravity-feishu-relay.git && cd antigravity-feishu-relay && npm i && npm run build && node dist/cli.js install
   ```
3. **自动配对** — 在机器人 1v1 私聊发 `/ls`，自动绑定账号并置顶目录卡。在卡片话题里回复可续聊对应桌面会话，主输入框发消息则开启新对话。

## 常用命令

| 位置 | 命令 | 作用 |
| --- | --- | --- |
| 飞书 1v1 | `/ls` | 发送或刷新置顶目录卡 |
| 飞书 1v1 | `/on` · `/off` | 开启或暂停交接（关闭后卡片原地置灰） |
| 飞书 1v1 | `/status` · `/reset` | 查看连接状态，或清空聊天后重建卡片 |
| Antigravity | `/handover` · `/handback` | 在桌面端切换交接开关 |
| 终端 | `agy-lark-relay status` · `watchdog install` · `uninstall --purge-config` | 查看状态、安装 macOS 崩溃看门狗或卸载清理配置 |

## 工作原理

```text
飞书 / Lark 1v1 ◄── WebSocket + HTTPS ──► 本地 Sidecar (Node.js) ◄── 127.0.0.1 RPC / Hooks ──► Antigravity 2.0
```

异步 Hook 通知（`PreInvocation`、`Stop`、`ask_question`，`< 5ms` HTTP 202）、尾读 `.jsonl` 同步大日志（30 MB+ 仍 `< 5ms`），以及每 30 秒自愈巡检对齐休眠/切网后的状态。

<details>
<summary><strong>配置与安全</strong></summary>

配置文件位于 `~/.config/agy-lark-relay/.env`（`0600`）：`FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`FEISHU_DOMAIN`（`feishu` | `lark`）、`ALLOWED_OPEN_IDS`（自动写入）、`RELAY_CHAT_ID`（自动写入），以及可选 `DEFAULT_MODEL`。

- 控制端口仅监听 `127.0.0.1`，每次启动生成 256-bit 随机 Bearer Token（恒定时间校验）。
- 所有入站事件校验 `app_id`、`ALLOWED_OPEN_IDS` 与 `RELAY_CHAT_ID`；收发图片均做魔数与体积校验。

</details>

<details>
<summary><strong>常见问题</strong></summary>

- **清空了聊天记录？** 在飞书发 `/reset` 或终端运行 `agy-lark-relay reset` 即可重建卡片。
- **电脑休眠或切网？** 长连接自动重连，30 秒同步自动补齐漏发的回复与卡片状态。
- **真的不用 `im:message.group_msg`？** 对，1v1 模式只需 `docs/feishu-permissions.json` 里的 10 项免审权限。

</details>

<details>
<summary><strong>本地开发</strong></summary>

```bash
npm install && npm run typecheck && npm run build && npm test
```

变更日志：[CHANGELOG.md](./CHANGELOG.md)

</details>

## License

[MIT](./LICENSE)
