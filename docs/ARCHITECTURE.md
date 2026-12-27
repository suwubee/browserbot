# BrowserBot 架构设计

> 浏览器自动化插件：可视化录制 / 编辑 + AI 生成与代理执行 + 真实底层输入 + 长流程编排。
> 本文说明：整体怎么分层、输入和提示条怎么处理、长流程怎么拆分与拼接。

## 0. 结论速览

| 问题 | 结论 |
|---|---|
| 底座 | **自研轻量 MV3 插件**：原生 JS，零构建、零依赖，加载即用 |
| 外联 | 只连用户配置的模型服务；本机服务只监听 127.0.0.1 |
| 真实输入与提示条 | 输入层做成**可替换驱动**，默认「**智能**」：DOM 事件为主、网络监听用页面挂钩，常规流程**不接管页面、不出现提示条**；需要全程真实输入时用扩展 CDP（配合 `--silent-debugger-extension-api`）、**远程 CDP**或**系统级输入**（见 5.8） |
| 长流程 | **片段（可单独存储、有输入输出约定）+ 工作流（call 串联）+ 自动生成的流程图 + 断点续跑**；不做 n8n 式自由画布；AI 负责拆解、生成、探索固化，执行阶段确定性重放 |
| AI 接口 | Claude Messages / OpenAI Responses / Chat Completions 三种风格可切换，各自按官方文档使用提示缓存，并可一键检测缓存是否命中 |
| 可移植 | 流程 JSON + 片段约定与平台无关；可导入宏文件 |
| 验证 | 真实 Chrome 156 端到端测试 78 项 + 单元测试全部通过；真实网站上亚马逊、TikTok、GitHub、豆瓣等流程跑通；用真实模型（OpenAI 兼容网关）验证了生成、自检、代理、固化与缓存命中 |

---

## 1. 设计取舍

- **直接用日常浏览器**：登录态、插件、配置都在，不需要另开一个自动化专用的浏览器。
- **可视化优先**：录制、拾取、步骤编辑、流程图，不写代码也能用和维护。
- **结构化 JSON + 语义定位**：AI 生成和修复都比三列表加 XPath 稳定。
- **流程格式和输入驱动是两条稳定的边界**：流程 JSON 不依赖执行底座，驱动可替换；加新的输入方式只动驱动层，已有流程不用重写。
- **从页面加载一开始就能抓接口**：在 document_start 挂钩，逐条抓 SSE 与 WebSocket 消息（见 5.6）。

---

## 2. 顶层架构

```mermaid
flowchart TB
  subgraph 入口
    UI[侧边栏 / 标签页编辑器<br/>录制·拾取·步骤·流程图·AI·日志]
    BR[本机 bridge<br/>HTTP API · MCP stdio · Python 客户端]
    SC[定时任务 chrome.alarms]
  end
  API[统一 API（background.js）<br/>面板、bridge、测试调用同一套方法]
  subgraph 编排层
    WF[工作流：call 片段 · forEach · if · waitUser · export]
    SEG[片段：params / outputs / startUrl / goal，独立作用域]
    CK[断点续跑 · 多标签并行 · 运行历史]
  end
  subgraph 执行层
    RUN[执行器 runner：解释 DSL、自动等待、重试、备选定位、AI 自愈]
    EXP[安全表达式引擎（无 eval）]
  end
  subgraph 感知（内容脚本）
    LOC[定位引擎<br/>open/closed shadow-root、同源及跨域 iframe]
    SNAP[页面快照 · 录制器 · 拾取器 · DOM 动作]
  end
  subgraph 动作驱动
    D0[auto 智能（默认）：DOM 为主，必要时才接管]
    D1[dom：合成事件]
    D2[cdp：chrome.debugger]
    D3[remote：bridge → 远程调试端口]
    D4[native：系统级输入（本机服务）]
  end
  subgraph AI 层
    AI[规划 · 生成 · 代理 · 固化 · aiClick · 抽取 · 自愈]
    PROTO[Claude Messages / OpenAI Responses / Chat Completions<br/>提示缓存 · 用量与命中统计]
  end
  UI --> API
  BR --> API
  SC --> API
  API --> WF --> SEG --> RUN
  API --> CK
  RUN --> EXP
  RUN --> LOC
  RUN --> SNAP
  RUN --> D0 --> D1 & D2
  RUN --> D3
  RUN --> D4 --> BR
  RUN --> AI --> PROTO
  D3 --> BR
```

设计原则：

- **一套 API**：面板能做的事，bridge / MCP / Python / 测试都能做（`background.js` 的 `API` 表）。
- **眼与手分离**：内容脚本负责"看"（定位、读取、快照、几何坐标），驱动负责"做"（真实输入）。换驱动不影响定位与流程。
- **AI 编译、引擎执行**：AI 用在编写阶段（规划、生成、探索固化）和失败兜底（自愈），日常运行是确定性的重放，成本低、可审计、可复现。
- **零构建**：原生 ES 模块，改完即可在 `chrome://extensions` 里重新加载。

---

## 3. 模块分布

| 模块 | 文件 | 行数 | 职责 |
|---|---|---:|---|
| 统一 API / 调度 | `extension/background.js` | 599 | API 表、运行调度（多标签并行）、录制 / 拾取协调、定时任务、规划落地、片段固化 |
| 执行器 | `extension/lib/runner.js` | 1430 | DSL 解释（控制流、片段作用域）、智能引擎选择、自动等待、超时体系、重试 / optional、备选定位、AI 自愈、断点、全部命令实现 |
| 拟人算法 | `extension/content/human.js` | 122 | 轨迹、落点、按键与操作间隔的计算；内容脚本和后台共用，不碰页面 |
| 驱动：CDP | `extension/lib/cdp.js` | 555 | 拟人鼠标轨迹、真实键盘（含 macOS 编辑命令）、滚轮、拖拽、上传、截图、对话框、网络监听（含 SSE 消息、WebSocket 帧）；ext / remote 两种传输 |
| DSL | `extension/lib/dsl.js` | 241 | 命令表（唯一事实来源）、别名与宏转换、结构校验、片段约定字段 |
| 表达式 | `extension/lib/expr.js` | 329 | 词法 + Pratt 解析的安全表达式、模板插值、白名单函数 |
| AI | `extension/lib/ai.js` | 536 | 三种协议、提示缓存、规划 / 生成 / 代理 / 定位 / 抽取 / 自愈、抓取字段修正、视觉兜底、缓存检测 |
| 操作标签 | `extension/lib/tabtags.js` | 336 | 多个 AI 同时操作：谁占着哪个标签页、占用 / 释放 / 空闲超时、哪些是 AI 自己开的、何时关掉、AI 的名字、标签组（见第 9 节） |
| 存储 | `extension/lib/store.js` | 146 | 流程、设置、断点、历史、持久变量、持久数据集（chrome.storage.local） |
| 演示 | `extension/lib/examples.js` | 157 | 内置演示（带输入参数）；更新时补充缺失的、升级未改动的 |
| 桥接客户端 | `extension/lib/bridge.js` | 120 | 扩展作为 WebSocket 客户端连 bridge；双向 RPC；远程 CDP 事件 |
| 定位引擎 | `extension/content/locator.js` | 528 | 定位语法、链式、相对定位、role、快照、稳定定位生成 |
| 内容脚本 | `extension/content/content.js` | 869 | DOM 动作（兼容 React / Vue 受控输入）、读取 / 抓取（含正则提取）、录制器、拾取器、高亮、网络挂钩数据 |
| 网络挂钩 | `extension/content/netHook.js` | 567 | 智能 / DOM 模式的 listen：只在监听期间注册，页面环境挂钩 fetch / XHR / WebSocket / EventSource，流式响应边到边读；停止后恢复原生函数 |
| 数据包解析 | `extension/lib/netparse.js` | 147 | 两条监听路径共用：JSON / SSE / NDJSON 解析、types 规范化、`pick` 取值 |
| 面板 | `extension/ui/panel.*`、`panel-port.js` | | 编辑、运行、录制、设置。端口连接后用只读的 state 确认后台就绪，断线时中止在途请求，重连只恢复界面数据 |
| 插件更新 | `extension/lib/updates.js`、`extension/ui/updates.js` | | GitHub 正式版本检查与按系统下载。检查独立于后台初始化，正常结果缓存 24 小时，失败后间隔至少 1 小时再自动查询 |
| 本机服务 | `bridge/*.go` → `extension/bridge/bin/` | 约 1500 | Go 单文件程序（各平台约 7 MB，只用标准库）：HTTP API、MCP（HTTP 地址 + stdio）、插件连接、本机消息主机、安装 / 登录启动、按需打开浏览器、静默重启与桌面图标、远程 CDP 代理；token + Origin 校验（见第 9 节） |
| Python 客户端 | `extension/bridge/browserbot.py` | 354 | 脚本接口（`page.ele(...).input(...)`、`page.listen`） |
| 测试 | `tests/` | 2029 | 真实 Chrome 测试工具、测试站点、模拟模型服务、真实网站测试 |
| 开发浏览器 | `tools/dev-browser.mjs` | | 启动装好插件的开发用 Chrome（独立配置、静默参数、调试端口），支持重新加载插件 |
| 多语言 | `extension/i18n/` | 124 + 语言包 | `$t()`、语言包加载与回退、页面翻译；`languages.json` 列出语言，每种语言一个 `<代码>.json`（约 850 条） |
| 开发者 API 页 | `extension/ui/devapi.*`、`devdocs.js` | 362 | MCP 接入配置、给 AI 编程工具的参考提示词、MCP 工具 / HTTP 方法 / 命令 / 定位 / 表达式参考 |
| 语言包工具 | `tools/i18n.mjs` | 100 | `sync`：命令说明从 dsl.js 同步到中文语言包；`check`：键、占位符、HTML 标签、代码引用一致性 |
| 打包 | `tools/build-bridge.mjs`、`tools/package.mjs` | | 编译各平台服务程序；按系统打出 mac / win / linux 三个安装包 |

---

## 4. 能力一览

✅ 已具备 · ◐ 部分具备 · ✗ 不具备

| 能力 | 状态 | 说明 |
|---|:-:|---|
| 定位语法（`#` `.` `@` `@@` `@\|` `@!` `text` `tag` `css` `xpath`） | ✅ | 另加 `role:`、链式 `>>`、`nth=` |
| 相对定位 parent / next / prev / child | ✅ |  |
| 穿透 shadow-root（含 closed） | ✅ | closed 通过 `chrome.dom.openOrClosedShadowRoot` |
| 同源 / 跨域 iframe | ✅ | 快照、拾取与录制提供完整的 `#outer >> #inner >> #submit` 路径，也支持唯一的 `opts.frame` URL 片段 |
| 真实输入（isTrusted） | ✅ | 三种驱动，见第 5 节 |
| 默认不出现调试提示条 | ✅ | 智能引擎 |
| 遮挡时自动等待 | ✅ | 系统级输入会在目标仍被遮挡时停止点击。CDP 可退回 JS 点击 |
| 备选定位 / 定位自愈 | ✅ | 录制自动生成备选；可选 AI 自愈 |
| 网络监听 listen / waitPacket | ✅ | JSON 自动解析；智能模式用页面挂钩，不接管页面；`count` / `fitCount` / `all` 控制取几个包 |
| 数据流：SSE / WebSocket 逐条、NDJSON | ✅ | `types: EventSource / WebSocket`；fetch 的 SSE 流也能逐条拿到；见 5.6 |
| 请求改写 / 拦截（Fetch 域） | ✗ | 规划 |
| 带登录态请求 / cookies | ✅ | `request` 在页面环境 fetch |
| 下载并等待完成 | ✅ | `download` / `waitDownload` |
| 上传、拖拽、对话框、初始化脚本 | ✅ | 上传可指定文件框、关联标签或打开文件选择器的按钮 |
| 截图（元素 / 整页） | ✅ |  |
| 多标签并行 | ✅ | 每个标签页同时一个运行 |
| 录制 / 拾取 / 可视化编辑 | ✅ |  |
| 断点 / 单步 / 从某步运行 | ✅ |  |
| CSV 数据驱动 | ✅ | 导入 CSV 为变量 + `forEach` |
| 片段 / 工作流 / 断点续跑 | ✅ | 第 7 节 |
| 人工介入（验证码、扫码） | ✅ | `waitUser`，有等待上限 |
| 超时体系（元素 / 页面 / 单步 / 整体） | ✅ |  |
| 持久变量、数据集、变化通知 | ✅ | 监控类流程（粉丝、价格、Star） |
| 定时运行 | ✅ | `chrome.alarms` |
| AI 生成 / 规划 / 代理 / 固化 | ✅ |  |
| AI 视觉定位点击 | ◐ | `aiClick`，开启视觉后可返回坐标 |
| 图像识别 / OCR（本地） | ✗ | 可用多模态 AI 替代，本地 OCR 规划 |
| 系统级鼠标键盘 | ✅ | 浏览器内的操作，见 5.8；不操作其它桌面程序 |
| 外部调用：HTTP / MCP / Python | ✅ |  |
| 运行报告（HTML） | ✗ | 目前有运行历史与日志，报告规划 |

---

### 4.1 iframe 和文件上传

`extension/lib/frames.js` 通过 `webNavigation.getAllFrames` 获取活动文档。父子内容脚本分别报告子窗口在 `window.frames` 中的位置，后台按父文档 ID 和位置配对，能区分同一网址的多个框架。快照按可见文档分配文字和元素上限，并给定位加上逐层的 iframe 前缀。每次操作定位后用 `documentId` 投递后续消息，计算输入坐标时逐级累加内容区偏移。浏览器限制访问、隐藏或没有响应的子页面可能不会出现在快照中。

`extension/lib/upload.js` 用 CDP 在目标文档的扩展隔离环境内操作文件控件。传入绝对路径时，先用独立文件框验证可读性，再通过 `DOM.setFileInputFiles` 选择文件。对于自定义按钮，先启用 `Page.setInterceptFileChooserDialog`，只处理目标文档的文件选择事件，等待上限为 3.5 秒，结束后关闭拦截。面板选择的文件通过临时 Blob URL 交给本次运行，按块传输后用 `DataTransfer` 填入文件框并派发合成的 `input` 和 `change` 事件。大文件建议使用绝对路径。网站的后续提交和成功状态需要单独验证。

上传进度只报告面板文件已传到目标文档的字节百分比。配置 `opts.success` 时，执行器先检查结果提示尚未显示，选好文件后等待新提示。若同时配置 `opts.failure`，优先检查错误提示。超过 `opts.timeout` 或网站报告失败后不会自动重发。需要手工点击提交的网站请将提交和结果检查安排在独立步骤中。

## 5. 调试提示条与输入驱动

### 5.1 实测（Chrome 156，有界面；2026-12-23 在 Chrome 159 上重测前两行和最后一行，相同）

| 方式 | 接管前视口高度 | 接管后 | 输入是否 isTrusted |
|---|---:|---:|:-:|
| 扩展 CDP，默认启动 | 813 | **757**（出现约 56px 提示条，断开后仍会停留一段时间） | ✅ |
| 扩展 CDP，`--silent-debugger-extension-api` 启动 | 813 | **813** | ✅ |
| 远程 CDP（`--remote-debugging-port` + bridge） | 813 | **813** | ✅ |
| DOM 合成事件 | 813 | 813 | ✗ |

### 5.2 网站能感知什么

- 提示条本身是浏览器界面，网页**读不到**。
- 能感知的是：提示条出现 / 消失引起的**视口高度变化**（resize）；合成事件的 `isTrusted=false`、`:hover` 不变、没有 `sourceCapabilities`（实测见 5.7）；以及 CDP 的某些副作用。常被提到的 `Runtime.enable` 本项目不调用；在 Chrome 156 上，用错误对象的 `stack` 读取器探测它的老办法已经探测不到（对照实测：调用后仍未触发）。
- 没有任何方式能保证"无法被识别"。本项目的立场是：在**用户自己的真实浏览器和登录态**里、用**真实输入**、去掉提示条；不做指纹伪装。

### 5.3 真实输入从哪里来

`isTrusted=true` 不是改事件得到的，要让事件经过浏览器的输入管线：一是调试协议（扩展的 `chrome.debugger`，或 `--remote-debugging-port`；后者从 Chrome 136 起必须用独立的用户数据目录），二是操作系统发出的鼠标键盘事件（5.8）。

### 5.4 默认的「智能」引擎

默认引擎把能做的都做在不接管页面的前提下：

| 能力 | 不接管页面时的做法 |
|---|---|
| 点击、输入、选择、勾选、滚动 | DOM 事件（兼容 React / Vue 受控输入）；输入后校验字段值，未生效才改用真实键盘 |
| 弹窗 alert / confirm / prompt | 在页面环境接管，按设置自动确定或取消 |
| `target=_blank` 链接 | 合成点击被浏览器拦截时自动补开新标签 |
| 带登录态请求 `request` | 在页面环境注入函数发出 fetch |
| 元素截图 / 可见区域截图 | `captureVisibleTab` 加裁剪 |
| 网络监听 `listen` | 监听期间注册页面挂钩（document_start），抓 fetch / XHR，以及 SSE 消息、WebSocket 帧（见 5.6）；停止后页面恢复原生函数 |

只有上传、拖拽、初始化脚本、整页截图、页面安全策略禁止执行脚本时的 `eval`、以及抓取文档本身的响应才需要临时接管。检测到 Chrome 是用静默参数启动的（接管时视口不变），本次浏览器会话内自动全部改用真实输入。

实测：在普通启动的 Chrome 里用默认设置运行 6 个内置演示（亚马逊搜索、亚马逊详情、TikTok 粉丝、TikTok 搜索、GitHub Star、接口监听），全部 **0 次接管、视口高度不变**。

### 5.5 本项目的驱动与推荐

| 驱动 | 原理 | 提示条 | 前提 | 推荐场景 |
|---|---|---|---|---|
| `auto` | DOM 为主，必要时临时接管 | 常规流程不出现 | 无 | **默认**：日常浏览器直接使用 |
| `cdp` | chrome.debugger | 用启动脚本静默模式即可去掉 | 日常配置即可 | 需要全程真实输入：日常浏览器 + `tools/start-chrome-mac.command` |
| `remote` | bridge 连接远程调试端口 | 无 | 独立配置目录 + bridge 加 `--cdp 9222` 启动 | 专用自动化账号 / 服务器 |
| `dom` | 合成事件 | 无 | 无 | 轻量场景、对 isTrusted 不敏感的内部系统 |
| `native` | 系统级输入（macOS CGEvent / Windows SendInput / Linux X11 XTEST，见 5.8） | 无 | 本机服务；macOS 要授权辅助功能 | 需要真实事件又不想用调试接口和启动参数（运行时占用鼠标） |

**什么时候提醒有提示条**（`runner.js` 的 `checkInfobar` / `confirmInfobar`）：最早只看接管后视口有没有变矮，带静默参数的浏览器里只要运行时窗口变矮 80px 就误报。现在：
- 本机服务能看到浏览器的启动参数，带了静默参数就不再判断；
- 否则要求窗口大小、页面宽度、缩放都没变，只有视口矮了 30–120px，并且断开后视口恢复（提示条约 5 秒后消失），才提醒；
- 后台标签页的视口不更新，不拿来判断。

**一键静默重启**（`lib/browser.js`、`bridge/restart.go`）：本机消息主机沿父进程找到启动它的浏览器（所以 Edge 里重启的是 Edge），另起进程请它正常退出，再用原来的参数加 `--silent-debugger-extension-api --restore-last-session` 打开。不强制结束还有窗口的浏览器。插件事先存下标签页列表，重开后核对，缺的补上。只有面板里的用户能触发。
- Chrome 隔两三秒才把标签页的变化写到磁盘，收到退出信号时不补写（实测：新配置里刚开完页面就退出，一个标签页都恢复不了；等到写过盘再退出就全部恢复）。所以退出前先等 3 秒。
- 判断浏览器是否退出要排除僵尸进程：由本机服务打开的浏览器是它的子进程，退出后没收尾时 `kill(pid, 0)` 仍然成功，曾因此误报「没有退出」、不再重新打开。
- 退出前先把静默参数记进 `config.json`：这时别的 AI 正好有任务、服务自己去打开浏览器，打开的也是静默的。

**桌面图标**（`bridge/shortcut.go`）：设置页「生成桌面图标」→ 本机消息 `shortcut` → 本机服务 `POST /shortcut`（只收进程号和文字，浏览器的程序和参数由服务自己查）。macOS 是 `.app`（主程序是一行 shell 脚本，`LSArchitecturePriority` 写明芯片，否则没装 Rosetta 的电脑会要求安装），Windows 是 `.lnk`，Linux 是 `.desktop`。双击运行 `browserbot-bridge silent --shortcut <编号>`：没开就静默打开，已静默就切到前台，否则先问再重启。
- 必须由服务来写：Chrome 声明了 `LSFileQuarantineEnabled`，它启动的程序写出的文件都带 `com.apple.quarantine`，未签名的 `.app` 带着它双击会被拦下。服务由 launchd 启动，没有这个问题。服务若是由 Chrome 启动的（安装时用了 `--no-autostart`），就报错说明，不去抹掉标记。
- 文字按生成时的界面语言存在 `~/.browserbot/shortcuts/`；重启前请插件存标签页列表（`prepareRestart`，只存列表，不关任何东西），插件没连着就靠浏览器自己恢复。

**不抢前台**：运行开始、切换和新开标签页都不激活标签页，除非用户正看着流程所在的那个。真实输入需要页面渲染，对后台标签页用 `Emulation.setFocusEmulationEnabled`。真实点击打开的新标签页会被浏览器放到前台，随即切回（来源用 `webNavigation.onCreatedNavigationTarget` 认，`openerTabId` 是用户正看着的那个）。没有静默启动时截图只能切过去截，截完切回。`waitUser` 和系统级输入仍会切到前台。

### 5.7 拟人操作与页面实测

算法在 `extension/content/human.js`（经典脚本，内容脚本在隔离环境加载，页面看不到；后台 `import` 同一个文件），只做计算：轨迹 `path`（贝塞尔曲线 + 钟形速度 + 垂直于路径的低频抖动，远距离 55% 分两段；用时按费茨定律，点上的 `dt` 是距上一点的毫秒数）、落点 `clickPoint`、`dwell` / `pressMs` / `keyHold` / `keyGap`、步骤停顿 `stepPause`（按命令类型取中位数的对数正态，7% 概率加长；非人手操作的命令为 0）。设置 `human` 总开关、`humanPace` 节奏（fast / normal / slow），流程的 `settings` 可以覆盖。

- 真实输入：`cdp.mouseMove` 逐点发送，不在点之间 sleep（输入事件按帧确认，约 16ms 一次）；窗口被挡住时渲染很慢，超出预算（计划时长 3 倍 + 0.5 秒）就直接到终点。按下时带 `force: 0.5`，否则 pointerdown 的 `pressure` 是 0（真实鼠标是规范规定的 0.5）。
- 合成事件：`moveTo` 按 `dt` 定时，把 `pointermove` / `mousemove` 发给每一点上实际的元素，跨元素时补 over / out / enter / leave。点击落在指针下最深的元素上再冒泡（目标被遮挡时仍发给目标本身）。移动途中元素被替换就重新定位，挪开了就补一小段。页面不可见时不做轨迹和停顿。
- 输入分段发送（每段 24 字）：单条消息有 30 秒上限，「停止」也能在两段之间生效。超过 300 字不逐字敲。
- 提交表单之前先等按键时长：提交可能立刻跳转，之后就来不及回复了。

实测（Chrome 156，`npm run test:signals`；输入统计用无界面浏览器，否则真实鼠标划过窗口会混进数据、窗口被挡住时时间不准，第一次就因此得到一次 `isTrusted=true` 的点击和 481 秒的异常结果）。同一组 27 步操作：

| 页面观察到 | 智能（改前 → 改后） | 真实输入（改前 → 改后） |
|---|---|---|
| `isTrusted` | false → false | true → true |
| 点击时目标 `:hover` / `sourceCapabilities` | 否 → 否 | 是 → 是 |
| 每次点击前的 mousemove | 1.0 → 30.1 | 20.7 → 33.0 |
| 偏离直线最大距离（px） | — → 18.3 | 19.6 → 23.4 |
| 移动速度变异系数 | — → 0.73 | 0.63 → 0.69 |
| 点击点偏离中心（px） | 0.2 → 13.9 | 7.7 → 13.8 |
| 到位后停顿（ms） | 0 → 91 | 117 → 150 |
| 按下到抬起（ms） | 0 → 87 | 130 → 149 |
| 按键间隔（ms） | 0 → 156 ± 123 | 125 ± 64 → 234 ± 172 |
| 按键按住（ms） | 0 → 75 | 1 → 132 |
| 操作之间的间隔（ms） | 327 ± 44 → 852 ± 511 | 323 ± 98 → 629 ± 335 |
| mousemove 带 movementX/Y | 0% → 100% | 99% → 100% |
| pointerdown 的 pressure | 0 → 0.5 | 0 → 0.5 |
| 整组用时（秒） | 8.9 → 54.7 | 35.9 → 63.0 |

真实输入的按键时长比算法大（后台定时器被节流到几十毫秒）。智能引擎的轨迹只对读 `mousemove` 的页面逻辑有意义，检查 `isTrusted`、`:hover` 的页面看到的仍是合成事件。`listen` 用页面挂钩时，页面自己的 `toString` 看 `fetch` 是原生的，但新 iframe 的 `toString` 能看出被替换（停止监听后恢复）；真实输入引擎用 CDP Network，没有这一项。

`navigator.webdriver`：普通启动、`--silent-debugger-extension-api`、`--remote-debugging-port` 为 false；`--remote-debugging-pipe`、`--enable-automation` 为 true。测试和开发浏览器用 pipe 加载插件，所以 `tests/real-demos.mjs` 的环境与日常启动的 Chrome 不同。

这些数字只说明页面能看到什么，没有在任何平台的风控上验证过，也不做指纹伪装、不改 `isTrusted`。

### 5.8 系统级输入（`native` 引擎）

事件由操作系统发出，经本机服务：`bridge/input.go`（请求处理与保护）+ `input_darwin.go`（cgo 调 CoreGraphics，所以 macOS 版要用 clang 编译，`tools/build-bridge.mjs` 负责）/ `input_windows.go`（syscall 调 user32）/ `x11.go`（Linux，X11 的 XTEST 扩展）/ `input_other.go`（其它系统不支持）。只接受插件连接（`/ext`）发来的 `input.*` 请求，HTTP API 和 MCP 调不到。

插件这边（`extension/lib/runner.js`）：

- 占用真实鼠标键盘，所以只有用户在设置里把引擎选成它才生效：`nativeAllowed` 由后台按保存的设置算出，流程的 `settings`、步骤的 `opts.engine`、API 传的参数都改不了。同一时间只给一个运行用（`Run.nativeOwner`）。
- `nativePoint`：`goal = o + (p + off) * k`。初值是估算（`screenX`、`screenY + outerHeight - innerHeight * 缩放`）；移动后内容脚本只认 `isTrusted` 的 `mousemove`（`pointerWatch` / `pointerSeen`），没到位就按实际位置算出 `o`，两次观察能算出 `k`（高分屏下屏幕坐标和页面坐标的比例可能不是缩放值）。估算的位置落在页面外（比如侧边栏开在左边）时先到页面中间校正。确认到位才按下，确认不了就报错，绝不盲点。窗口几何不变时复用校正结果。
- 轨迹由 `H.path` 算好成批发给服务，服务按 `dt` 回放（比从后台逐点发精确，定时器也不受节流）。
- 系统级点击在停顿结束后再次检查浏览器焦点。按元素点击时，`inputArm` 以原始句柄、最后一次可信鼠标位置和逐层命中检查确认目标可用。页面返回的点击次数不足时，步骤报告未确认并禁止自动重试。页面导航可能销毁内容脚本，关键流程仍应验证业务结果。
- 只有开始时才把窗口带到前台；中途用户切走了就停下，不和用户抢。
- 键盘分块发送（第一块只有一个键，用来发现输入法），每块之后确认页面还有键盘焦点。

服务这边的保护：每个动作之前确认前台程序是浏览器（macOS 取最上层普通窗口的进程路径，不需要屏幕录制权限；Windows 取前台窗口的进程路径），键盘每个键都确认；每个动作和轨迹的每个点之前确认指针还在上次的位置，用户动了鼠标就报错；出错、运行结束或插件断开时松开按住的键和按钮。错误是错误码（`input:denied`、`input:not_front`、`input:user_moved`、`input:unsupported`），由插件按界面语言显示。

macOS 的授权认的是程序的签名身份和「责任进程」，真机上测出两点：

- 由 Chrome 的本机消息主机启动的服务算不到自己头上，所以 macOS 上优先用 `launchctl kickstart` 启动登录项那个任务（`startWithLaunchd`），这样服务只代表它自己。
- ad-hoc 签名的身份随内容变化，每次更新都要重新授权。`tools/build-bridge.mjs` 用保存在 `~/.browserbot/signing/` 的自签名证书签名（单独的钥匙串，不进搜索列表，不要上传），同一台电脑编译的更新不用重新授权；证书不可用时退回 ad-hoc。

判断前台优先用辅助功能接口取有键盘焦点的程序（Spotlight 这类浮层、没有窗口的程序也算得对），还没授权时退回最上层普通窗口。系统级事件发出后没有回执（CDP 有），所以点击和按键之后等页面收到真实的 `click` / `keyup` 再继续，否则勾选之类的结果还没变（`inputArm` / `inputSettled`）。

真机实测（`tests/measure-native.mjs`，会真的移动鼠标、敲键盘，手动运行；2026-11-05，macOS 27.2，Chrome 156，只在本地测试页上）：点击、输入大小写和符号、勾选、悬停、按键、双击、中文粘贴、滚轮、页面缩放 125% 全部正确；页面看到 `isTrusted`、`:hover`、`sourceCapabilities` 都是 100%，`pressure` 0.5，按下到抬起 117 ± 30ms，按键间隔 122 ± 86ms，0 次 `chrome.debugger.attach`，视口高度不变，粘贴后剪贴板的文本放回去了，滚轮 +500 得到 `scrollY` 500。

Windows 11 实测使用 Chrome 159 和 Edge 159，单屏 125% 显示缩放。两个浏览器的 4 档网页缩放测试共命中 48 次，系统记录到 48 对鼠标按下和抬起事件。另行验证了目标预先被遮挡、悬停出现遮罩、悬停后禁用三种情况，修正后均在按下前停止。混合 DPI 多屏、不同输入法和真实 Linux 桌面仍需验证。

测试用 `BROWSERBOT_INPUT_HELPER` 换成假驱动（`tests/fixtures/fake-input-helper.mjs`，协议是每行一个 JSON，经 CDP 发事件），能模拟窗口被挡住、前台不是浏览器、用户动鼠标、没有授权、输入法接走按键、屏幕坐标偏差和比例，端到端测试不碰真实的鼠标键盘。

### 5.6 数据流抓取（SSE / WebSocket）

页面挂钩和 CDP Network 域两条路径都支持，语义一致：`listen` 的 `types` 含 `EventSource` 时逐条交付 SSE 消息，含 `WebSocket` 时逐条交付收发的帧；完整响应里的 `text/event-stream` 解析为事件数组、NDJSON 解析为数组；`waitPacket` 支持 `count` / `fitCount` / `all` / `pick`。

| 引擎 | 做法 | 说明 |
|---|---|---|
| `auto` / `dom` | 页面挂钩：fetch / XHR 的响应克隆一份边到边读；替换 `WebSocket` / `EventSource` 构造函数（只在要这两类消息时） | 不接管页面、无提示条（测试统计 `chrome.debugger.attach` 为 0）；EventSource 只能收到默认的 `message` 事件 |
| `cdp` / `remote` | `Network.eventSourceMessageReceived`、`webSocketFrame*`；fetch / XHR 的 SSE 流用实验性的 `Network.streamResourceContent` 边到边读（不可用时在结束后整体补发） | 含命名事件；能抓到监听前已建立的 WebSocket（无 URL 过滤时） |

对页面的影响（页面挂钩）与对应措施：

- **不消耗、不阻塞页面的响应**：读的是克隆（tee）的一份；页面拿到的仍是原来的 `Response`，只晚一个微任务；请求失败时页面看到的错误、未处理拒绝与原生相同。流式读取（`getReader`、`pipeThrough`、`for await`）、中止请求、WebSocket 收发的行为不变（测试中页面自己读到的内容与不监听时逐字节一致）。
- **内存有上限**：单个文本响应 8M 字符、二进制 256KB、单条消息 1M 字符；缓冲区按条数和总大小淘汰；图片 / 音视频 / 字体不克隆。达到上限或停止监听时取消克隆的那一份。
- **隐蔽**：不用 `window.postMessage`（改用私有事件名，页面的 `message` 监听收不到）；不留全局变量和实例属性（请求信息存在 WeakMap）；替换的函数保持原名、参数个数、属性描述符、`toString`、静态常量、`instanceof` 与 `constructor`；只在监听期间存在，停止后恢复原生函数；没在监听的标签页即使在监听期间加载了挂钩，也会在页面加载完成后恢复。无法做到的：异常调用栈里能看到扩展脚本的帧；挂钩只在顶层页面，iframe 与 Worker 里的请求抓不到。
- **已知限制**：克隆后要两份都取消浏览器才断开连接。页面中止请求（AbortController，最常见）不受影响；页面放下自己那一份（`for await` 中途 break、`pipeThrough` 后取消、读完释放）会在 1～2 秒内察觉并取消克隆；但页面只调用 `reader.cancel()` 而不释放时无从得知，该连接会保持到流结束、达到上限或停止监听（实测不监听时约 10ms 断开）。需要完全无影响时用 `cdp` / `remote` 引擎。

---

## 6. 流程模型（DSL）

- 一个流程是一个 JSON：`{ name, vars, steps: [{ cmd, target, value, opts, targets, comment }] }`，片段 / 工作流再加 `kind / goal / startUrl / params / outputs`。
- 54 个命令，分为导航、交互、等待 / 断言、数据、网络、流程控制、AI 七类，完整参考见 [DSL.md](DSL.md)（由命令表自动生成）。
- 命令表是唯一事实来源：编辑器下拉、结构校验、AI 提示词、文档都从它生成，不会互相漂移。
- 兼容：导入宏文件（`{Name, Commands:[{Command, Target, Value}]}`，定位前缀自动转换）。
- 表达式是安全子集（MV3 禁止 eval，流程条件也不应能执行任意代码）；需要执行页面 JS 时显式用 `eval` 命令。

---

## 7. 长流程：片段 + 工作流

### 7.1 为什么不做 n8n 式自由画布

1. 浏览器自动化流程本质是"顺序 + 循环 + 分支 + 子流程"，结构化 DSL 足够表达，且大模型生成结构化列表远比生成带坐标和连线的图稳定。
2. 自由画布的编辑器、连线校验、布局本身就是一个大项目，收益主要在跨系统集成（发消息、写数据库），这正是 n8n 的强项。
3. 所以：**流程图是由结构自动生成的视图**（可展开片段、点击节点跳到对应步骤、可导出 Mermaid），编辑仍在步骤列表 / JSON / AI 里完成；需要跨系统编排时，让 n8n 通过 HTTP 调用本插件（第 9 节）。

### 7.2 片段（segment）

一个片段 = 进入某个页面后完成一件完整的事（登录、搜索、抓取列表、进入详情提取字段、填写提交）。每个片段单独保存，可以单独运行和测试。

| 约定字段 | 作用 |
|---|---|
| `goal` | 目标说明，AI 生成 / 固化 / 自愈时使用 |
| `startUrl` | 起始页；当前页面不匹配时自动打开，片段因此可以独立运行 |
| `params` | 输入参数（名称、默认值、说明） |
| `outputs` | 输出变量 |

声明了 `params` / `outputs` 的片段在**独立作用域**运行：参数取值优先级为 `opts.args` → 调用方同名变量 → 默认值；结束后只把 `outputs` 带回调用方（`value` 指定变量名时，单个输出直接赋值，多个输出赋为对象），内部变量不会泄漏。

### 7.3 工作流（workflow）

工作流就是用同一套 DSL 串联片段：

```json
[
  { "cmd": "call", "target": "搜索商品", "opts": { "args": { "keyword": "${keyword}" } } },
  { "cmd": "waitUser", "value": "如出现验证码请手动处理" },
  { "cmd": "call", "target": "抓取列表页", "value": "items" },
  { "cmd": "forEach", "target": "items", "value": "it" },
  { "cmd": "call", "target": "详情补充", "value": "d", "opts": { "args": { "url": "${it.link}" }, "retry": 2 } },
  { "cmd": "end" },
  { "cmd": "export", "target": "rows", "value": "商品.csv" }
]
```

### 7.3.1 运行范围

流程的 `scope`：省略是一个标签页，`{type:'sites', sites:[…]}` 是匹配网站的标签页，`{type:'browser'}` 是所有网页标签页（`lib/scope.js`）。后台的 `runBatch` 依次在已打开的标签页里各运行一次，一个失败不影响其它的，别人占着的跳过，返回每个标签页的结果。

### 7.4 断点续跑

- 运行失败或被停止时，记录顶层流程的位置（步骤序号 + 循环进度 + 变量）；面板上出现「从断点继续」。
- **片段是重试的最小单位**：中断发生在片段内部时，续跑会从这个片段的开头重新执行（因此片段最好以 `startUrl` 或明确的导航开始）。
- 流程在中断后被修改过（步骤指纹不一致）时拒绝续跑，避免错位执行。

### 7.5 AI 与人工的分工

```mermaid
flowchart LR
  A[长需求] -->|AI 规划 / 人工拆分| B[片段清单 + 工作流骨架]
  B --> C{片段在哪个页面}
  C -->|当前页| D[AI 生成步骤]
  C -->|需要走到对应页面| E[AI 探索并固化<br/>录下动作 → 稳定定位 → 参数化]
  C -->|人工| F[录制 / 拾取 / 编辑]
  D & E & F --> G[确定性片段]
  G --> H[工作流确定性运行<br/>断点续跑 · 并行 · 定时]
  H -->|定位失效| I[备选定位 → AI 自愈 → 提示采用]
```

- **AI 规划**：把长需求拆成片段（目标、起始页、输入、输出），并给出工作流骨架；尚未确定步骤的片段先放一个 `ai` 步骤，可以直接运行（由 AI 现场完成），之后再固化。
- **探索并固化**：AI 在真实页面上按约定完成一次，执行过的动作自动换算成稳定定位，并把本次参数的取值替换回 `${参数名}`，之后无需 AI 即可用新参数重放。
- **人工**：随时可以录制、拾取、编辑，或在工作流里放 `waitUser` 处理验证码、扫码等环节。

### 7.6 串联与梳理已有流程

实际使用中流程往往是零散积累的：录制一段、AI 执行后保存一段、再追加一段。面板「串联 / AI 梳理流程」提供两条路：

- **按顺序串联（确定性，不调用 AI）**：`chainFlows` 按给定顺序生成 `call` 步骤。利用 `call` 的约定——片段输出按名称写回调用方变量、片段参数按同名变量取值——不需要写 `args` / `value` 就能把前一个的输出接到后一个；还没有来源的参数汇总为工作流的 `params`，运行前弹出参数表单。
- **AI 梳理**：`aiReorganize` 把选中流程（去掉空字段与禁用步骤）交给「流程整理器」提示词，要求只使用原有步骤和定位：拆分 / 合并 / 去重 / 参数化，片段注明来源流程（`from`），需要人工确认的写进 `notes`。返回的方案先经过结构校验（`validateFlow`、`call` 目标是否存在），在 AI 页预览，确认后复用 `createFromPlan` 创建片段与工作流；原流程不改动。
- AI 代理的执行结果可以直接「保存为片段」：写入变量的步骤（extract / scrape / set / request / waitPacket 等）自动成为片段输出，便于后续串联。

---

## 8. AI 层

### 8.1 场景

| 场景 | 入口 | 产出 |
|---|---|---|
| 规划 | AI 页「拆解为工作流」 | 片段 + 工作流（可一键创建） |
| 生成 | AI 页「生成流程」、片段「AI 生成步骤」 | 可反复运行的流程 / 片段步骤 |
| 代理 | AI 页「直接执行」、`ai` 命令 | 完成任务，并记录可保存为流程的确定步骤 |
| 固化 | 片段「AI 探索并固化」 | 参数化的确定步骤 |
| 视觉 / 语义定位 | `aiClick` | 按描述点击（开启视觉后支持 canvas / 图片按钮） |
| 抽取 | `aiExtract` | 按描述抽取结构化 JSON |
| 自愈 | 设置中开启 | 定位失效时根据快照给出新定位，面板提示「采用」 |
| 生成后自检 | 生成流程时自动进行 | 在当前页面试跑抓取步骤，取不到值的字段交给 AI 依据真实 HTML 修正后再验证 |

视觉默认只做兜底：代理和 `aiClick` 先用文本快照，只有文本定位失败、页面几乎没有可交互元素、或模型要求查看截图时才附带截图；模型不支持图片时自动退回纯文本。

### 8.2 协议与提示缓存

所有请求都把**不变的系统提示**（DSL 说明、定位语法、规则，数千 token）放在最前，可变内容（页面快照、需求）放在最后，并按用途设置不同的缓存键（生成 / 代理 / 抽取 / 规划 …）。

| 协议 | 缓存方式（以官方文档为准） | 用量字段 |
|---|---|---|
| Claude Messages（`/v1/messages`，API 版本 `2026-10-21`） | system 块上打 `cache_control`（默认 5 分钟，可选 1 小时）；Claude 当前模型最小可缓存前缀 512 tokens | `cache_read_input_tokens` / `cache_creation_input_tokens` |
| OpenAI Responses（`/v1/responses`） | 静态提示作为首条 `developer` 消息（顶层 `instructions` 不能设断点，且续接时不会延续）；`prompt_cache_key`；缓存时长：GPT-5.5 及更早用 `prompt_cache_retention`（`in_memory` / `24h`），GPT-5.6+ 用 `prompt_cache_options.ttl`（`30m` / `12h`）；可选显式断点 `prompt_cache_breakpoint`；可选 `previous_response_id` 服务端会话续接（需 `store=true`，默认关闭） | `input_tokens_details.cached_tokens` / `cache_write_tokens` |
| Chat Completions（`/v1/chat/completions`） | OpenAI 官方：`prompt_cache_key`（+ 缓存时长）与 `max_completion_tokens`；兼容网关：自动前缀缓存（如 DeepSeek），可选在 system 块标 `cache_control`（如通义千问） | `prompt_tokens_details.cached_tokens`（DeepSeek 为 `prompt_cache_hit_tokens`） |

- 设置页「检测缓存」会把同一请求连续发两次，用第二次的用量判断缓存是否真正命中。
- 代理每一轮都在日志中输出「输入 / 缓存命中 / 输出」token 数，结束时给出合计。
- Claude 官方地址默认开启服务端拒答回退（`fallbacks: "default"`）。JSON 解析失败时的重试不会伪造 assistant 轮次，以免触发新模型对历史改写的校验。

---

## 9. 外部接入

- **本机服务**（`bridge/`，Go 编译成各平台约 7 MB 的单个程序，随插件放在 `extension/bridge/bin/`）：扩展不能监听端口、也不能自己启动程序，所以由本机服务在 `127.0.0.1:17310` 提供 HTTP API、MCP 地址和插件连接（`/ext`，WebSocket）。最初用 Node 脚本实现，但用户电脑不一定有 Node，接入命令里还要写各系统不同的文件路径；改成编译好的程序 + MCP 地址后，各系统的接入方式完全相同（Node 运行时单个就有 140 MB，Go 程序约 7 MB）。
- **怎么启动**：
  - 一次性安装 `browserbot-bridge install <插件ID>`：复制到 `~/.browserbot/bin`，登记本机消息主机 `com.browserbot.bridge`（macOS / Linux 写各浏览器用户数据目录下的 `NativeMessagingHosts`，含开发浏览器的独立目录；Windows 写 HKCU 注册表），并设为登录后运行（LaunchAgent / 启动项 / XDG 自启动）。macOS 上更新时先停旧服务，等 launchd 真正注销掉旧任务再登记新的：`launchctl bootout` 命令返回时旧任务往往还在收尾，紧接着登记会失败（错误 5），而 `launchctl load` 失败时退出码也是 0，所以是否成功以能不能查到任务为准（`bridge/launchd.go`）。插件下载当前平台的程序（扩展自身网址不能直接下载，页面里先转成 blob），并按系统生成这条命令（macOS 先 `xattr -c` 去掉下载隔离标记；Windows 用 PowerShell，先 `Unblock-File`）。装好后不用重启 Chrome（实测）。macOS 上终端第一次读「下载」文件夹时系统会弹出访问询问，命令停在那里等（询问被别的窗口挡住时看起来像卡住了）：命令开头先 `echo` 一句说明，安装提示里也写明怎么允许、选了不允许后去哪里打开。
  - 下载的文件名：用 `<a download>` 下载，让 `browserbot-bridge(.exe)` 成为 Chrome 的默认文件名，下载期间再用 `onDeterminingFilename` 放进 `BrowserBot/` 并覆盖旧文件。不用 `chrome.downloads.download` 的 `filename`：下载管理类扩展常按默认名重新指定文件名，后安装的扩展优先，会把它盖掉；blob 地址的默认名是随机 ID，没有 `.exe` 的文件 Windows 不会运行（用户实际遇到，测试里用一个这样的扩展复现）。文件名仍不对时，安装命令先复制成 `.exe` 再运行。
  - 安装包按系统分开（`npm run pack`）：每个 zip 只带该系统的程序，Windows 包约 3.6 MB，全部系统放一起约 15 MB；装错系统的包时，下载按钮给出提示。
  - 文件名带 `.exe` 后，Windows 上的 Chrome 会提示「可能有害」（没有数字签名的程序都会这样），下载停在等待确认：页面调用 `chrome.downloads.acceptDanger` 弹出 Chrome 的「保留 / 舍弃」确认，并在按钮下方说明、给出「打开下载列表」；按钮不变灰，再点一次重新弹出确认，不会重复下载。拦截、取消等结果按 Chrome 的错误码给出对应说明。
  - 服务有自己的版本号（`bridge/VERSION`，只在服务程序改动时升；`tools/build-bridge.mjs` 同时写入 `extension/bridge/version.json`）。已连接的服务比插件包里带的旧时才提示重新下载安装，插件升级不必每次重装服务。
  - 连接状态、服务状态与版本变化时后台广播 `bridge` 事件，设置在别处改了时广播 `settings`：已打开的侧边栏与开发者 API 页立即刷新（之前要等重新打开）。
  - 勾选「本机桥接」：`chrome.runtime.connectNative` 启动主机，主机确保后台服务在运行（没有就以新会话 / 脱离作业对象的方式启动，关浏览器也不会被结束），回告端口、token、版本，并记下插件 ID 与启动它的 Chrome 的程序路径和 `--user-data-dir` / `--profile-directory`。插件把端口与 token 写回设置，不用手动填；未安装、为别的插件 ID 安装（`forbidden`）、服务启动失败都会显示对应提示，等待安装时页面每 5 秒检测一次。
  - 插件等本机消息主机确认服务就绪后再连接 WebSocket，避免服务尚未监听端口时出现 `ERR_CONNECTION_REFUSED`。手动启动服务或断线重连时，插件已有 token 才会探测本机的 `/ping`。探测请求不带凭据，确认返回的服务名为 `browserbot-bridge` 后才建立连接。
  - 浏览器没开：工具调用到达而插件没连上时，服务先等几秒重连，仍没有就用记下的方式执行 Chrome 程序并打开 `chrome-extension://<ID>/ui/connect.html?port=…`（Chrome 已在运行时由同一用户数据目录的实例接收网址），连接页启用本机桥接、连上服务后继续执行任务；最长等 60 秒。
  - token 只有一份：`~/.browserbot/token`（服务、插件、Python 客户端共用）。只有使用这个文件的服务写 pid 文件；token 变化后旧服务会被识别（`/ping` 报告的 pid 与 pid 文件一致才结束），手动用 `--token` 运行的服务不会被结束。
  - 端口被占用：主机启动服务前先看端口上有没有程序在监听。是另一个 BrowserBot 服务（token 不同，例如用别的 `BROWSERBOT_HOME` 或 `--token` 运行、测试留下的）时，不替用户结束它，回告它的版本、进程号、程序位置（`/ping`）和结束命令（`kill <pid>` / `taskkill /PID <pid> /F`），插件按界面语言显示，结束后点「检测」或等闹钟重试就会连上；是其它程序时提示换端口。不再启动注定失败的服务、干等 8 秒。
  - 两个浏览器（或两个配置）都勾选了本机桥接：服务一次只连一个插件，后连上的接管，先连的收到关闭码 4000。以前它按 3 秒重连，两边会一直互相挤掉；现在它不重连，每 15 秒问一次 `/status`，对方断开后再连上，设置页说明情况，点「检测」可以改用这边。保存其它设置不会断开重连。
- **HTTP**：`POST http://127.0.0.1:17310/api/<方法名>`，请求头带 `Authorization: Bearer <token>`。常用方法：`runSteps`、`run`（`wait: true` 等待结果）、`snapshot`、`screenshot`、`listFlows`、`saveFlow`。
- **n8n 等编排工具**：用 HTTP Request 节点调用 `/api/run` 运行某个工作流并取回变量，再接发消息、写库等节点。
- **MCP**：编程工具连接 `http://127.0.0.1:17310/mcp`（Streamable HTTP：POST 返回 JSON，只有通知时 202，不提供 GET 推送流），请求头带 token；只能用命令启动的客户端运行 `browserbot-bridge mcp`（stdio，转发给本机服务，服务没运行时先在后台启动）。工具包括 `browser_snapshot`、`browser_run_steps`、`browser_run_flow`、`browser_save_flow`、`browser_screenshot` 等；`browser_run_steps` 的描述里带插件连接时发来的命令表与定位语法（缓存在 `~/.browserbot/docs.json`），快照的文本排版由插件完成（`snapshot` 的 `format: 'text'`）。
- **Python**：`extension/bridge/browserbot.py`（开发者 API 页也可下载），只用标准库。
- **开发者 API 页**（`ui/devapi.html`，设置 → 本机桥接 或 菜单「开发者 API 与 MCP 接入」打开）：显示本机服务状态，未安装时给出下载按钮与本机的一次性安装命令；生成 Claude Code / Codex / Cursor / VS Code 的 MCP 接入配置（地址 + token，页面上 token 打码，复制完整内容）；提供两份**参考提示词**（MCP 版、HTTP / Python 版），复制到编程工具后，AI 即知道有哪些工具、怎么小步执行、步骤 JSON 格式、常用命令、定位语法与表达式；另有 MCP 工具、HTTP 方法、全部命令（可搜索）的参考。提示词随界面语言变化，命令说明与面板共用同一份语言包。
- **多个 AI 同时操作（操作标签）**：几个编程工具共用一个浏览器时，A 正在填的表单可能被 B 点走；B 的调用不传 tabId 时会落在 A 的活动标签页上。做法：
  - 看不用标签，动要标签。快照、读取、列标签页、截图（前台的）谁都可以；点击、输入、跳转、运行流程前要拿到标签页（`extension/lib/tabtags.js`）。别人占着就拒绝、不排队：AI 能自己换一个标签页，排队只会让它干等；错误信息说明是谁、多久没动、下一步怎么做（`browser_open_tab` / `browser_tabs`）。
  - 身份：MCP Streamable HTTP 的会话号（`Mcp-Session-Id`，服务在 initialize 时发出，客户端之后每次带上，`DELETE /mcp` 结束会话）；stdio 方式由转发程序保存会话号，stdin 关闭时发 DELETE。服务重启后不认识的会话号照样接受（插件那边还记得名字和标签），不要求客户端重新握手。插件把 `clientInfo.name` 映射成显示名并编号（Claude Code #1、#2）。脚本用 `X-BrowserBot-Agent` 请求头（URL 编码，可以是中文）或 `agent` 参数。面板里的用户是 `user`：平常运行不占用，确认接管时才占，且不会因空闲过期；只有面板能强行接管（经服务来的 `force` 会被去掉）。没有身份的调用不占用，也不能动别人占着的。
  - 状态放在 `chrome.storage.session`：后台休眠后还在，浏览器关掉就清空。每分钟一次的闹钟清掉已关闭标签页的、过期的标签；24 小时没出现、也不占用标签页的 AI 不再记名字。
  - 放开：AI 释放、空闲超时（默认 5 分钟，设置里可改；运行中不算空闲，从运行结束时起算）、标签页关闭、会话结束。
  - 新标签页归属：只认页面发起的打开（`webNavigation.onCreatedNavigationTarget`：链接、`window.open`），不用 `tabs.onCreated` 的 `openerTabId`——经 CDP 新开的标签页也带着当时前台标签页的 openerTabId，测试里被错当成了 AI 的。`newTab` 命令自己开的标签页直接归运行者。`switchTab` 按网址 / 标题找时先找自己在用的，再跳过别人占着的匹配项，只有它们匹配时报出是谁占着；AI 用序号和 `last` 时只数自己在用的标签页、按打开先后（窗口里还有用户的标签页，后台页面打开的新标签页又排在用户那个的旁边，按窗口顺序数会落到用户的页面上）。`closeTab` 退回时只退到自己在用的；关掉的是最后一个就停在那里，后面还有步骤才报错。后台页面里点 `target=_blank` 链接时，判断「有没有打开」也按来源页面认：只看 `openerTabId` 会以为没打开、再补开一个。
  - 下载归属：下载出现的那一刻判断——那一刻正在运行的运行里，标签页网址等于下载 `referrer` 的那个，没有 referrer 时按网站。最初在 `waitDownload` 取到这个下载时才判断，测试里发起它的运行已经结束，只剩一个运行，就被当成了自己的。分不清时报错，不去拿可能是别人的文件；插件自己发起的下载（`byExtensionId`）不归任何 `waitDownload`。
  - 共用一个窗口：`openTab` 默认在最近用过的普通窗口（无痕窗口不算）里开后台标签页（`active: false`）。CDP、远程调试和 DOM 引擎都能在后台标签页里工作，代价是后台页面的定时器被浏览器节流；以前每个 AI 会话一个窗口，几个 AI 一起工作时窗口铺满屏幕。没有任何窗口时才新建。
  - 复用：同一个 AI 再次 `openTab` 时，把它自己开过、没在运行的标签页换成新网址并等加载完；`newTab: true` 或同时来的第二个调用另开。它操作过的用户标签页不拿来换网址。没有身份的调用照旧每次新开一个并切到前台。
  - AI 开的标签页记在 `st.opened`（谁开的、最近一次使用），和操作标签分开：标签空闲 5 分钟就放开，标签页要空闲 `closeIdleMin`（默认 30 分钟）才关。两个时间不同，是因为 AI 常常隔十几分钟回到原来的页面继续，5 分钟就关会丢掉登录中的、填了一半的页面。读取和快照也算使用。`newTab` 命令和运行中页面打开的，只有来源标签页也是它开的才算它开的。
  - 关闭：`releaseTab` 释放自己的全部标签，其中自己开的一并关掉；正在运行的、传了 `keep` 的不关。会话结束只释放，由空闲关闭收尾（客户端断线重连很常见，刚断开就关会丢页面）。空闲关闭跳过用户正在看的（从他最后一次看算起）、固定的、用户接管或在面板里释放过的（记 `keep`）。因空闲关掉的留最近 5 个记录，AI 再用时报出原因，不落到用户当前的标签页上。
  - 离开前确认：页面注册了 `beforeunload`、又被真实输入操作过时，`chrome.tabs.remove` 会把这个标签页切到用户面前弹框，并且一直不返回。关闭和换网址前先让页面里的 `BeforeUnloadEvent` 不再触发确认（`allowLeave`）。
  - AI 单独的窗口（系统级输入，或 `newWindow: true`）：`chrome.windows.create({ focused: false })`，相对当前窗口错开 48 像素（完全被挡住的窗口 Chrome 会降低刷新频率）；错开后超出屏幕太多时 Chrome 不接受这个位置（无头模式下遇到），改用默认位置。标签组（`tabGroups` 权限）标题「🤖 名字」，释放时解散。
  - 面板不跟踪外部 AI 的运行（否则 AI 一运行，面板的运行按钮就一直是灰的），停止 / 暂停按钮也只管自己的；运行 id 加了计数，几个 AI 同一毫秒开始运行也不重号。

---

## 10. 安全

- 流程、设置、断点都只存在本机浏览器（`chrome.storage.local`）。API Key 以明文存放在本机扩展存储中，后续可改为每次输入或接入系统钥匙串。
- 本机服务只监听 127.0.0.1，除 `/ping`（只返回程序名、版本、pid、程序位置）外所有请求必须带 token，拒绝带网页 Origin 的请求（防止网站跨站驱动浏览器），也拒绝 Host 不是 127.0.0.1 / localhost / ::1 的请求（防止经 DNS 重绑定同源读取 `/ping`）；扩展只允许连接本机地址。本机消息主机只接受安装时登记的插件 ID（`allowed_origins`）。
- 远程调试端口等同于浏览器的完全控制权：只在专用配置目录上开启，只绑定本机。
- 表达式引擎没有 eval；录制时密码框的内容自动替换为 `${password}` 变量，流程声明保密的输入参数 password（`secret: true`）：运行表单里用密码框、必填，「保存为默认值」不保存它（流程会被导出、分享）。步骤里引用了却从没赋值的变量（`${名称}`）运行时报错，不再悄悄替换成空字符串。
- 经 bridge（脚本 / MCP 客户端）读取设置时，AI 的 API Key 与 bridge token 返回为 `***`：AI 编程工具可以操作浏览器，但拿不到模型密钥。
- OpenAI 服务端会话续接默认关闭（开启后数据会保存在 OpenAI）。

---

## 11. 测试

- `tests/lib/harness.mjs`：用 `--remote-debugging-pipe` 启动隔离配置的 Chrome，通过 `Extensions.loadUnpacked` 加载扩展（Chrome 137+ 正式版已移除 `--load-extension`），再调用扩展 Service Worker 里的同一套 API。
- `tests/site/`：本地测试站点（遮挡层、延迟元素、对话框、open / closed shadow-root、同源 / 跨域 iframe、分页接口、下载、SSE / NDJSON / 不会结束的流 / WebSocket 回显）。
- `tests/fixtures/rename-ext/`：模拟下载管理类扩展（按默认名重新指定每个下载的文件名），验证服务程序下载后仍叫 `browserbot-bridge(.exe)`。
- 真正的侧边栏（`chrome.sidePanel.open`，与用户点工具栏图标相同）里用 CDP 真实点击按钮：录制（新建流程 / 追加 / 取消）、导入 CSV 与删除流程的确认框、未安装时下载本机服务（含模拟 Chrome 的「可能有害」状态）。只调 API 的测试发现不了这类界面问题：录制本身正常，但面板把录下的步骤追加进了当前打开的演示流程、丢了开始的 open，新流程也不会出现。面板的确认 / 输入框用自己的 `<dialog>`，不用浏览器原生 `confirm` / `prompt`。对话框的结果在点按钮（表单 `submit`，带按钮的 value）或按 Esc（`cancel`）时立即取得，不等 `close` 事件：`close` 稍后才派发，点「取消」后马上又点「运行」时，上一次的 `close` 会被新打开的对话框收到、当成取消（真实侧边栏测试里约五次出现两次）。运行参数表单里按回车 = 运行（表单的默认按钮是排在前面的「取消」）。后来又加了：录制密码后运行时输入、端口被别的 BrowserBot 服务占用时的提示（结束它后点「检测」）；这个测试还发现很长的程序路径撑出横向滚动条、盖住了「检测」按钮。
- `tests/lib/mock-llm.mjs`：同时模拟 Chat Completions、Responses、Claude Messages，校验请求格式和缓存参数，不消耗真实额度。
- 多个 AI：两个身份经接口互相操作（拒绝、只读、不传 tabId 用自己的、只能停自己的、释放、空闲超时、关闭标签页）；运行中打开的新标签页、`switchTab`、两个运行同时下载；MCP 会话（HTTP 与 stdio，各自的名字、标签组、结束会话就释放）、`X-BrowserBot-Agent` 请求头和 Python 客户端；真实侧边栏里的标签页列表、接管确认、设置页的释放与空闲时间。共用窗口：两个会话只有一个窗口、用户的页面留在前台、释放后各自开的消失而用户的留着（含离开前要确认的页面）；复用、同时开两个、系统级输入另开窗口；空闲关闭的先后与例外；谁开的、`switchTab` 的序号与 `last`、`closeTab` 关掉最后一个。
- `tests/unit/i18n.test.mjs` 与 `tools/i18n.mjs check`：语言映射、回退链、占位符、内容脚本错误翻译、开发者文档与 bridge 工具一致；各语言包键名、占位符、`${…}` 表达式、HTML 标签与中文源一致。
- `tests/restart.test.mjs`（`npm run test:restart`）：真实侧边栏里点「静默重启浏览器」，隔离配置的 Chrome 真的退出并由本机服务重开，核对静默参数、两个窗口和标签页。调试接口装的插件重启后不保留，测试会再装一次并放回标签页列表，所以「正常安装的插件重启后自动恢复」这一步没有覆盖到。接着测桌面图标：真实侧边栏里生成，用 `open` 双击它，覆盖没开、已静默、普通开着三种情况（最后一种用 `--yes` 跳过确认框，刚开完页面就重启也要全部恢复）。
- 运行：`npm test`（需要 Node 22+ 和 Google Chrome）。

- `tests/real-sites.mjs` / `tests/real-demos.mjs`：在真实网站上运行常见流程，并统计接管次数和视口变化（需要外网）。
- `tests/measure-signals.mjs`：只开本地测试页，统计网页脚本在各启动方式和输入模式下能看到什么（见 5.7）。
- 数据流在真实网站上验证过（隔离的无头 Chrome，默认引擎）：quotes.toscrape.com 滚动加载接口（含页面加载时的请求），Wikimedia EventStreams 公开 SSE（页面分别用 EventSource 与 fetch 流式读取，均逐条拿到消息，页面自己的读取不受影响）；监听本身 0 次接管。
- 用真实模型验证过（OpenAI 兼容网关，Chat Completions）：连接、缓存命中（第二次 2524 输入中 2304 命中）、在亚马逊页面生成流程并自检修正后运行（22 条商品字段完整）、多轮代理登录并提取后固化，固化步骤不调用 AI 重放结果一致。

**尚未验证的部分**。Claude 与 OpenAI Responses 两种协议只用模拟服务验证了请求格式。Windows 的启动脚本、桌面快捷方式以及真实的下载安全提示还需要单独验证。TikTok 关键词搜索需要登录，只验证了未登录时的暂停提示。

---

## 12. 可移植性

流程 JSON 和片段约定不绑定执行底座，输入驱动可替换：换一种输入方式或执行环境时，只动驱动层或做格式转换，已有流程不用重写。

## 13. 路线图

- **P1**：网络请求拦截 / 改写（Fetch 域）；HTML 运行报告；流程 → Python 代码生成；API Key 安全存储。
- **P2**：本地 OCR / 图像识别（或完全交给多模态 AI）；团队共享流程（通过 Git 仓库同步片段库）；片段版本管理。

---

## 14. 多语言（i18n）

- **语言**：简体中文（源语言）、繁體中文、English、Español、Português (Brasil)、Français、Deutsch、日本語、한국어、Русский。设置 →「界面语言 · Language」切换，默认「自动」跟随浏览器界面语言（zh-HK / zh-TW → 繁體，es-419 → Español，不支持的语言 → English）。开发者 API 页右上角也可以切换。
- **语言包**：`extension/i18n/<代码>.json`，嵌套 JSON，`{name}` 为占位符。缺少的条目依次回退到该语言的 fallback（繁體 → 简体，其余 → English）再到简体中文。新增语言：在 `languages.json` 加一行，复制 `en.json` 翻译，运行 `npm run i18n:check`；浏览器扩展列表里的名称与说明在 `extension/_locales/`（Chrome 按浏览器语言选择）。
- **覆盖范围**：面板与开发者 API 页（HTML 用 `data-i18n` 系列属性，JS 用 `$t()`）、运行日志与错误、右键菜单、内置演示（名称、说明、注释、数据集名称；切换语言时把未改动过的演示换成新语言版本）、命令说明与定位语法（中文原文仍以 `dsl.js` 为准，`i18n:sync` 同步到中文语言包，其他语言翻译后放在各自语言包的 `cmd` / `cat` / `locatorHelp`）。
- **启动**。MV3 后台顶层同步注册监听器，`initI18n` 用扩展内的 URL 异步读取语言列表和词典。避免在后台模块依赖中静态导入 JSON，部分 Chromium 版本从磁盘恢复 worker 时会因这种依赖启动失败。首次安装时 API 还会等待演示流程写入完成。
- **内容脚本**：页面里没有语言包。它们抛出 `§键§参数` 形式的错误，由后台 / 执行器按当前语言翻译；执行器按键名（而不是文字）判断定位写法错误。拾取提示、录制的密码提示由后台在开始时发给页面。
- **AI**：发给模型的提示词保持中文（便于维护和提示缓存），界面不是简体中文时追加「输出语言」要求，让生成的流程名称、注释、代理的思考与结论使用界面语言。
- **不翻译**：用户自己写的流程名称、注释和数据；命令名、定位语法、表达式等代码；bridge 终端日志与 MCP 工具描述（面向 AI，保持中文）。

