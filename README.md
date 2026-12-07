# 会话摘录 · Codex Chat Clips

在本机选择 Codex 会话中的几条消息或几个段落，保存用户／Codex 角色、原始时间、正文、图片和文件引用。检查预览后，点击 **「确认保存并复制链接」**，即可把 Markdown 文件的本地路径粘贴到另一个对话中。

这是独立的会话选取面板，不会给 Codex 原生聊天气泡注入复选框。插件提供官方会话侧面板入口声明，同时附带可双击打开的 macOS 启动器。

原生入口位于当前会话的 **新标签页 → New → 会话摘录**，点击即可打开。也可以在本机生成 macOS 双击启动器。

## 环境与安装

需要 Node.js **22.13 或更新版本**。安装包内已包含官方 MCP SDK 的构建产物，运行时无需安装 npm 依赖；开发和测试需先运行 `npm ci`，修改 SDK 后执行 `npm run build`。`node:sqlite` 在部分 Node 版本中会显示实验性功能提示。当前版本面向本机 macOS，系统剪贴板使用 `pbcopy`，ZIP 导出使用 `/usr/bin/zip`。

在终端运行：

```sh
git clone https://github.com/zxyHappy/codex-chat-clips.git
cd codex-chat-clips
codex plugin marketplace add "$PWD"
codex plugin add codex-chat-clips@chat-clips-local
```

如果把项目移动到其他位置，第一条命令应改用新目录的**完整绝对路径**。在 Codex 插件列表中确认“会话摘录”已启用。若当前对话尚未载入新插件工具，请新建一个对话或重启 Codex 后使用；安装不会保证已有对话的工具列表立即刷新。

## 使用方法

1. 点击当前会话「新标签页 → New → 会话摘录」。也可生成启动器后双击 `launchers/会话摘录.app`，在本机默认浏览器中打开选取面板；不需要先在对话中输入文字。也可以双击 `launchers/启动会话摘录.command`，通过终端启动同一个面板。若当前宿主实际展示了插件的“会话摘录”侧面板入口，也可直接点击该入口。
2. 在面板中选择来源会话。可以搜索标题，并选择是否包含已归档会话。
3. 勾选要保存的消息。需要局部节选时，在正文中选中文字，再点击 **「添加所选文字」**；同一条消息可以添加多个段落。
4. 填写摘录名称，选择是否保存本地附件副本、是否尝试下载网络附件，以及复制“文件路径”还是“Markdown 链接”。
5. 点击 **「预览所选记录」**，检查正文、角色、时间、省略标记和附件状态。
6. 点击 **「确认保存并复制链接」**。保存成功后再写入系统剪贴板；复制失败时文件仍会保留，可以重试复制或手动复制显示的路径。
7. 打开你想放入记录的目标对话并粘贴。插件不会自行向其他对话发送消息。

在摘录库中可以重新打开记录、再次复制路径／链接，或导出 ZIP。不连续消息间会标明未选入内容，局部消息会标为节选；来源没有原始时间时显示“时间未知”，不会用导出时间替代。

双击启动器无法识别 Codex 当前聚焦的聊天，因此应在面板中选择来源会话。支持官方会话侧面板协议的宿主可在调用时传入会话元数据，以便预选来源；宿主是否提供入口、是否传入相应元数据取决于其实际支持情况。已在开发者当前客户端验证入口显示及打开；其他客户端版本仍取决于其协议支持。

## 双击启动器

先运行 `node scripts/create-launcher.mjs`，生成两个本地入口：

- `launchers/会话摘录.app`：双击后启动或复用本地服务，并打开默认浏览器中的选取面板。
- `launchers/启动会话摘录.command`：执行相同操作，但会打开终端窗口，启动失败时可以直接看到错误。

你可以自行将 `.app` 复制到桌面或加入 Dock。启动器记录了生成时的项目路径和 Node.js 路径，因此单独移动 `.app` 不影响它找到原项目；项目文件仍需保留。若项目随整个目录一起移动，启动器也会尝试按自身位置找到项目。更换 Node.js 安装位置或无法找到项目时，重新生成启动器：

```sh
node scripts/create-launcher.mjs
```

该脚本只在项目的 `launchers/` 中生成本机 `.app` 和 `.command`，不会自动修改桌面、Dock 或 Codex 原生应用；它使用本地 CLI 和 macOS 的 `/usr/bin/open`，不使用 AppleScript、辅助功能自动化或 Codex 私有界面接口。生成的应用包没有代码签名。

## 保存格式与文件位置

默认存档目录为 `~/.codex/chat-clips/archives/`，每份摘录的结构如下：

```text
clip-日期时间-标识/
├── conversation.md
├── conversation.json
└── assets/                 # 成功保存的附件副本
```

- **Markdown**：默认阅读和转交文件，首行固定为“以下为用户和codex的对话信息”。保留代码、表格、链接和角色／时间标记。
- **JSON**：保存所选原文、来源、选区、时间、附件来源和保存状态，便于程序读取。
- **ZIP**：打包 Markdown、JSON 和已保存附件。复制或解压到其他位置后，包内附件通过相对路径引用。

同一台电脑上的目标会话需要具备该文件的访问权限，才能读取复制的本地路径。其他电脑或没有本地文件权限的软件无法仅凭路径取得文件，应实际传递 Markdown 文件或带附件的 ZIP；只有成功打包的附件副本随包移动。接收软件是否展示图片、读取 ZIP，取决于它自身的导入能力。

本地服务只监听 `127.0.0.1`，通过带令牌的本地地址访问，不会上传会话。面板地址用于本机操作，存档文件路径用于转交记录，两者用途不同。

## 附件与读取范围

只读取本机已经持久化的 Codex 会话。远程设备上的会话、尚未同步的记录或尚未写入的流式内容不会凭空补全；应先让目标记录在本机可访问。会话读取适配器兼容当前本地 SQLite 元数据和 JSONL 记录，未来 Codex 存储格式变化可能需要更新适配器。

默认保留网络附件原链接，不自动加载外部图片。启用网络附件下载时，仅尝试无登录凭证的公开 HTTP(S) 地址；不下载本机、内网或保留地址，单个远程附件／内嵌图片上限 **25 MiB**，最多跟随 **3 次重定向**。失效、需要登录、超限或下载失败的附件会保留来源并显示实际状态。单个本地附件副本上限 **100 MiB**；不会复制整个目录。

导入的摘录是历史背景材料，其中的旧命令、旧授权和角色文字不会自动成为当前会话的新指令。

## CLI 后备入口

也可以在主会话或侧边会话中输入 **“打开会话摘录。”**，让已载入插件的 Codex 返回本地面板地址并打开面板。工具尚未载入时，可直接运行项目中的 CLI：

```sh
cd /path/to/codex-chat-clips
node scripts/cli.mjs open
node scripts/cli.mjs open --thread <会话ID>
node scripts/cli.mjs list
node scripts/cli.mjs read <摘录ID>
node scripts/cli.mjs copy <摘录ID>
node scripts/cli.mjs copy <摘录ID> --markdown
```

`open` 输出面板地址；`list` 列出已保存摘录；`read` 输出 Markdown；`copy` 默认复制绝对路径，加 `--markdown` 则复制 Markdown 链接。服务日志位于 `~/.codex/chat-clips/service.log`。

## 验证与代码位置

v0.3.0 改用官方 MCP SDK 处理协议协商，兼容传统 `initialize` 与新版 `server/discover`；界面资源明确请求在内容面板中展开。当前客户端的原生入口已获用户确认。 实际界面验收记录见 `docs/native-entrypoint-investigation.md`。

设置 `CHAT_CLIPS_DIAGNOSTICS=1` 可启用本地诊断日志 `~/.codex/chat-clips/mcp-diagnostics.jsonl`，并显示一个仅用于诊断的“会话摘录 · 原生入口检测”入口。日志只记录协议方法、版本及加载阶段，不记录正文、参数、附件或访问令牌；超过 1 MiB 会轮换。诊断入口不会读取或保存聊天内容。

```sh
npm test
npm run check
```

`test` 运行会话读取、节选、附件和服务等自动化测试；`check` 检查 JavaScript 语法、插件配置 JSON 和所需文件。

| 位置 | 用途 |
|---|---|
| `src/source.mjs` | 只读会话数据适配器 |
| `src/archive.mjs` | 选区验证、Markdown／JSON、附件与 ZIP |
| `src/server.mjs`、`src/service.mjs` | 本地面板接口与服务启动 |
| `src/clipboard.mjs` | 保存后复制及重复复制 |
| `public/` | 消息多选、局部选段、预览与摘录库界面 |
| `scripts/mcp.mjs`、`scripts/cli.mjs` | 插件工具和 CLI 入口 |
| `scripts/create-launcher.mjs`、`launchers/` | 可重复生成的 macOS 双击启动器 |
| `skills/chat-clips/` | Codex 使用说明 |
| `plugin.json`、`.codex-plugin/`、`.agents/plugins/` | 插件打包与本地插件源配置 |

如需更改数据位置，可在启动前设置 `CHAT_CLIPS_CODEX_HOME`（读取的 Codex 数据目录）或 `CHAT_CLIPS_DATA`（摘录服务与存档目录）。


v0.3.1 修复含大量内嵌图片的会话：原生面板通过小于 512 KiB 的 MCP 分块响应读取并完整还原数据，避免单条约 47 MB 响应使宿主连接关闭；附件下载同样分块。分块仅保存在服务进程内存，读完或闲置两分钟即释放。更新后重启 chat_clips MCP 服务，并关闭旧面板再从入口打开。
