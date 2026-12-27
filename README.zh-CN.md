# BrowserBot 浏览器自动化

[English](README.md) · 简体中文 · [下载安装包](../../releases/latest) · [MIT 协议](LICENSE)

![抓取商品列表：左边是网页，右边是侧边栏里的步骤](docs/images/run.zh.png)

轻量浏览器自动化插件（Chrome MV3，零构建、零依赖）：

- **可视化**：录制、元素拾取、步骤编辑、断点 / 单步、自动生成的流程图
- **系统级鼠标键盘**。通过 macOS CGEvent、Windows SendInput 或 Linux XTEST 移动桌面指针并发送输入。网页收到 `isTrusted=true`，Windows 仍可识别软件注入的事件。
- **默认不弹调试提示条**：「智能」引擎以 DOM 事件为主，网络监听用页面挂钩；只有上传、拖拽等少数步骤才临时接管页面。需要全程真实输入（`isTrusted=true`）时，用「系统级输入」，或用静默参数启动 Chrome，或使用远程 CDP
- **简洁的定位语法**：`#id`、`@name=q`、`text=登录`、`tag:button@@text():提交`，自动穿透 shadow-root（含 closed）与 iframe
- **接口与数据流**：`listen` / `waitPacket` 直接拿接口 JSON；SSE（含 AI 对话常用的 fetch 流式响应）、WebSocket 消息逐条抓取，NDJSON 自动解析；默认引擎下同样不接管页面
- **AI**：一句话生成流程（生成后用真实页面自检、自动修正取不到值的字段）、长需求拆解为工作流、AI 代理执行并固化为确定步骤、视觉兜底、结构化抽取、定位自愈；支持 Claude / OpenAI Responses / Chat Completions，使用提示缓存
- **长流程**：片段（可单独存储、有输入输出约定）+ 工作流 + 断点续跑 + 多标签并行 + 定时运行
- **监控**：跨运行的持久变量、持久数据集（自动加时间列）、变化时系统通知、webhook 推送
- **不会无限等待**：元素等待、页面加载、单步最长时间、整个流程最长时间、人工等待都有超时
- **外部调用**：本机 HTTP API、MCP（Claude Code 等）、Python 客户端；「开发者 API」页给出各编程工具的接入配置和可直接复制的参考提示词
- **多语言**：简体中文、繁體中文、English、Español、Português、Français、Deutsch、日本語、한국어、Русский，在设置中切换（默认跟随浏览器）；AI 生成的名称、注释、思考也使用界面语言

架构设计见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，命令参考见 [docs/DSL.md](docs/DSL.md)。

## 快速开始

1. 在 [Releases](../../releases/latest) 下载与本机系统对应的安装包（文件名以 `-mac.zip`、`-win.zip`、`-linux.zip` 结尾），解压到一个不会删掉的文件夹。Chrome 打开 `chrome://extensions`（Edge 打开 `edge://extensions`），打开「开发者模式」，点「加载已解压的扩展程序」，选择解压出的文件夹。从源码安装时选择本仓库的 `extension` 目录，并先运行 `npm run build:bridge` 编译本机服务（需要 Go；不用本机桥接可以跳过）。
2. 点工具栏上的 BrowserBot 图标（或 `Alt+Shift+B`）打开侧边栏。右键图标可以在标签页中打开宽屏编辑器。
3. 选一个演示流程点「运行」：会先弹出参数表单，改成你要的关键词 / ASIN / 账号 ID 再运行。也可以「录制」一遍操作，或到「AI」页用一句话生成。点「录制」时如果当前流程已有步骤，会问是新建流程来录（新流程会出现在流程列表里）还是追加到当前流程末尾；点「停止录制」结束。录制时不会记下真实密码：密码框记成 `${password}`，流程多出一个保密的输入参数 password，每次点「运行」时输入（不保存）；通过 API / MCP 运行时用 `vars` 传入，没传就报错停下，不会输入空密码。

「开发者模式」需要保持打开：关闭后 Chrome 重启时会停用未打包的插件。

### 升级插件

打开侧栏的「设置」，顶部会显示当前版本、[GitHub 发布页](https://github.com/suwubee/browserbot/releases/latest)和「检查更新」按钮。默认每天检查一次正式版，有新版本时「设置」旁会出现圆点。选择「仅手动检查」可以关闭自动请求。检查只访问 GitHub 的公开发布接口，不发送流程、网页内容或接入密钥。

选择「每天检查并自动下载」后，浏览器会将对应系统的 ZIP 保存到下载目录下的 `BrowserBot` 文件夹。也可以点击「下载更新包」。下载完成后点「在文件夹中显示」，将 ZIP 解压到**原扩展目录**，替换同名文件。点「管理扩展」，重新加载 BrowserBot，再刷新要操作的网页。解压安装的扩展无法自行覆盖安装目录。使用同一个目录可以保持扩展 ID、本地流程和设置。

0.2.5 修复了首次安装和静默重启后面板可能为空的问题。更新旧版时需要重新加载一次扩展，之后后台唤醒时面板会自动恢复连接。已安装 0.2.4 本机服务的用户无需重装服务。

### 内置演示

| 演示 | 运行前要填的参数 | 说明 |
|---|---|---|
| 亚马逊搜索结果抓取 | 关键词、页数 | 翻页抓 ASIN、标题、价格、评分、评论数、链接，导出 CSV |
| 亚马逊商品详情与价格记录 | ASIN | 提取详情并追加到「亚马逊价格记录」数据集，可配合定时运行做价格监控 |
| TikTok 账号粉丝监控 | 账号 ID | 记录粉丝 / 关注 / 获赞，粉丝变化时发系统通知；打开「定时运行」即可定期监控 |
| TikTok 关键词搜索视频 | 关键词、滚动次数 | TikTok 未登录时不显示搜索结果，流程会暂停提示登录 |
| GitHub 仓库 Star 监控 | 仓库 | 用公开 API 拿精确数字，记录到数据集 |
| 监听接口数据包（滚动加载） | 滚动次数 | 先监听再触发，直接拿接口 JSON |
| AI 运行时代理 | 任务描述 | 需要先配置 AI |

演示丢了或想恢复原样：编辑器右上角「⋯」→「补回演示流程」（你改过的演示不会被覆盖）。

## 关于"正在调试此浏览器"提示条

Chrome 规定：任何插件只要调用 `chrome.debugger`，就会显示这条提示，插件无法自行隐藏。

BrowserBot 的默认「智能」引擎用 DOM 事件，不调用这个接口：点击、输入、选择、抓取、带登录态请求、截图、网络监听都不接管页面。只有以下情况才临时接管，此时会出现提示条：
- 上传文件、拖拽、初始化脚本、整页截图；
- 页面安全策略禁止执行脚本时的 `eval`；
- DOM 输入没有生效的输入框。

在不带静默参数的 Chrome 里实测：亚马逊、TikTok、GitHub、接口监听等 6 个演示全部 0 次接管，没有提示条。

如果希望**全程使用真实输入**又不出现提示条，有两种方式：

| 方式 | 操作 | 引擎 |
|---|---|---|
| 静默模式（日常配置） | 设置 →「静默重启浏览器」，确认后自动关闭并重新打开当前浏览器，窗口和标签页会恢复（要先装好本机服务）。也可以按面板给出的命令手动打开，命令对应你正在用的浏览器（Chrome、Edge、Brave 等） | 真实输入 CDP；「智能」检测到静默启动后也会自动全部改用真实输入 |
| 远程模式 | `bash tools/start-chrome-mac.command remote`，在新窗口加载插件；本机服务加 `--cdp 9222` 运行（`browserbot-bridge serve --cdp 9222`，见下方「本机桥接」）；设置中启用本机桥接 | 远程 CDP |

一键重启只在下次退出浏览器前有效；没提交的表单、无痕窗口会丢失，进行中的下载会中断。网页弹出「是否离开」时浏览器不会被强制结束，处理后再试一次。这个按钮只有你能点，AI 和脚本不能重启浏览器。

以后照常打开浏览器又会变回普通启动。想省事，就在设置里点「生成桌面图标」，以后都双击它：

| 双击时浏览器的状态 | 会怎样 |
|---|---|
| 没开 | 静默打开（要不要恢复上次的页面，按浏览器自己的启动设置） |
| 开着，不是静默启动的 | 先问你，同意后重启并恢复窗口和标签页 |
| 开着，已经是静默启动的 | 切到前台，不重启 |

图标由本机服务生成，对应你点按钮时用的那个浏览器；macOS 第一次生成时可能会问是否允许访问「桌面」，不允许就放到「应用程序」（你自己的主目录下）。卸载本机服务时会一起删掉。Windows 和 Linux 的图标还没有在真机上试过。

## 在哪个标签页运行

面板底部选择运行范围，范围随流程保存：

![运行前列出标签页让你确认](docs/images/scope.zh.png)

- **一个标签页**：当前标签页，或列表里指定的一个。
- **指定网站的标签页**：写 `example.com`（含子域名）或 `shop.com/orders*`，多个用逗号分隔。
- **整个浏览器**：所有网页标签页。

后两种在已经打开的标签页里依次各运行一次，运行前列出标签页让你确认，结束后汇总每个标签页的结果。某一个失败不影响其它的；正被 AI 占用的会跳过。

运行时**不会切走你正在看的标签页**：流程在后台标签页里照常点击和输入。只有这些情况会切到前台：等待人工处理（`waitUser`）、系统级输入、没有静默启动时截图（截完切回）。有些网页在后台不加载内容，可在设置里勾选「运行时把标签页切到前台」。

## 录制与手动设置

![录制中：网页右下角和侧边栏都显示步数](docs/images/record.zh.png)

![录制完成后，把输入的内容变成参数](docs/images/params.zh.png)

- 点「录制」后正常操作网页。面板和网页右下角都显示步数，可以暂停、停止；录错了点「撤销一步」。
- 录制中点「提取文字」或「等待出现」，再到网页上点元素，就加上对应步骤，不会触发网页上的点击。
- 停止后，勾选每次运行都要改的内容，它们会变成运行前询问的参数；然后可以直接「试运行」。
- 上传文件录成 `${file}`，运行时选择文件或填写绝对路径。密码不会被记下。
- 不想录制时，用步骤列表下方的「快速添加」：点「点击」「输入文字」等，再到网页上点选元素。

## 在 iframe 中定位和上传文件

在面板拾取元素，或用 MCP 的 `browser_snapshot` 查看页面。快照会把有访问权限的可见子页面正文和控件一起列出。可直接用本次快照的 `ref`，保存流程时推荐用完整的 `loc`。例如 `#outer >> #second >> #pick` 表示外层框架里第二个框架的上传按钮。普通定位先查主页面，再查可见的子页面。多个子页面同时匹配时请指定完整路径。

在侧栏点「快速添加 → 上传文件」，再到网页上点选控件，即可生成 `upload` 步骤。目标可以是隐藏的文件框、关联标签或能打开文件选择器的按钮，省略前面的 `click`。在侧边栏将值留空，运行时就能打开系统文件选择器。面板中本次选择的文件不会写进保存的流程。

```json
{"cmd":"upload","target":"#outer >> #second >> #pick","value":"D:\\资料\\样例.pdf"}
```

脚本、MCP 和定时任务请使用浏览器所在电脑的文件绝对路径。macOS 可用 `/Users/ana/Downloads/样例.pdf`，Linux 可用 `/home/ana/Downloads/样例.pdf`。多选框可传路径数组，文件名含分号时也请用数组。上传用到 CDP，可能出现调试提示。选好文件后请根据网站要求提交，并检查页面是否显示上传成功。

侧栏进度条显示文件从插件传到网页的进度。部分网站选好文件后会自动上传。可以用 `opts.success` 和 `opts.failure` 等待网站显示本次结果。以下示例在 30 秒内等到成功提示才继续，遇到错误提示会立即停止。两个提示在开始前都应处于隐藏或不存在的状态。选择文件后未能确认结果时，请先核对网站记录，插件会跳过该步骤的自动重试。

```json
{
  "cmd": "upload",
  "target": "#frame >> #pick",
  "value": "${file}",
  "opts": {
    "success": "#frame >> .upload-complete",
    "failure": "#frame >> .upload-error",
    "timeout": 30000
  }
}
```

MCP 的 `browser_snapshot` 在服务 0.2.4 起支持 `frame` 和 `maxItems`。前者填能唯一匹配子页网址的片段，后者设为 0 可以只看正文。

## 拟人操作

设置里的「拟人操作」默认开启，真实输入和「智能」的合成事件用同一套算法（`extension/content/human.js`）：

- **鼠标轨迹与抖动**：曲线路径，两头慢、中间快，带垂直于路径的低频抖动；远距离常分两段（先到目标附近，有时过冲，再修正）；用时随距离和目标大小变化（费茨定律）。
- **落点**：元素中心附近的正态分布，不落到边缘；到位后稍停再按下，按下到抬起有时长。
- **打字**：每个键按住一会儿，间隔随字符变化（词和句子之后更慢，连按同一个键更快），偶尔停顿。超过 300 字的文本不逐字敲（人也会粘贴）。
- **动态操作间隔**：按操作类型取中位数（打开页面后约 1.1 秒，点击后约 0.5 秒，按键后约 0.3 秒），随机浮动，约 7% 的概率明显停顿；`set`、`if`、`extract`、`waitFor` 这类不是人手操作的步骤不停顿。

设置里可以选节奏（快 / 正常 / 慢）或关闭拟人。代价是变慢：同一组 27 步操作，智能引擎从 2.6 秒（关闭）变成约 55 秒，真实输入从 1.9 秒变成约 63 秒。标签页在后台时没有人在动鼠标，定时器也被节流，这时不做轨迹和逐字停顿。

### isTrusted 从哪里来

`isTrusted` 由浏览器决定，脚本改不了：脚本用 `dispatchEvent` 发的事件永远是 false，经过浏览器输入管线的才是 true。拟人只改变动作的路径和节奏，不改变事件的来源。要得到 true 只有两条路：

| 做法 | 怎么选 | 代价 |
|---|---|---|
| CDP 输入（`Input.dispatchMouseEvent`） | 引擎选「真实输入 CDP」或「远程 CDP」 | 扩展方式默认有提示条，静默启动可去掉（这个参数对所有插件生效）；远程方式要用独立配置目录 |
| 系统级鼠标键盘 | 引擎选「系统级输入」 | 占用真实鼠标，窗口要在前台；macOS 要授权辅助功能 |

### 网页实际能看到什么

`npm run test:signals`（`tests/measure-signals.mjs`）只打开本地测试页（`tests/site/observe.html`），记录网页脚本能拿到的东西。结果只说明页面能看到什么，不代表任何平台的判定结果，也没有在任何平台的风控上验证过。下表是 Chrome 156 的数字；2026-12-23 在 Chrome 159 上重测，结论相同（时间类的数字每次会有出入）。

| 页面观察到（拟人开启） | 智能引擎 | 真实输入 |
|---|---|---|
| 点击、按键的 `isTrusted` | false | true |
| 点击时目标的 `:hover` | 否 | 是 |
| 事件带 `sourceCapabilities` | 否 | 是 |
| 每次点击前的 mousemove | 约 30 个 | 约 33 个 |
| 按下到抬起 | 约 87ms | 约 149ms |
| 操作之间的间隔 | 852 ± 511ms | 629 ± 335ms |
| `listen` 期间页面的 fetch | 被替换（新 iframe 的 `toString` 能看出来） | 不变（用 CDP Network） |
| 提示条造成的视口变化 | 无 | 普通启动 813 → 757；静默启动无 |

`navigator.webdriver`：普通启动、静默启动、`--remote-debugging-port` 都是 false；`--remote-debugging-pipe`（测试和开发浏览器加载插件用的方式）和 `--enable-automation` 是 true。所以不要用开发浏览器判断真实网站的反应。

## 系统级输入

引擎选「系统级输入」时，鼠标键盘事件由操作系统发出（macOS CGEvent，Windows SendInput，Linux X11 XTEST），经本机服务（`bridge/input*.go`、`bridge/x11*.go`）：页面收到 `isTrusted=true`，不接管页面，不需要启动参数，也没有提示条。拟人的轨迹、抖动和动态间隔同样生效。

- **前提**：勾选「本机桥接」。macOS 还要在「隐私与安全性 → 辅助功能」里授权，设置页有状态和按钮。Windows 不需要授权。Linux 需要 X11：X11 会话直接可用，不需要授权也不需要 root；Wayland 会话里浏览器要以 X11 方式运行（启动参数 `--ozone-platform=x11`），原生 Wayland 窗口收不到事件，这时所有动作都会被拒绝（提示浏览器不在前台）；没有图形界面时不支持。
- **代价**：运行期间占用你真实的鼠标键盘，浏览器窗口要留在前台。上传文件、整页截图仍要临时接管页面（会出现提示条）。
- **只有你能打开**：只有在设置或工具栏里把引擎选成它才生效，流程文件、单个步骤、AI 都不能自己打开。
- **不会动到别的程序**：每个动作之前确认前台是浏览器，键盘每个键都确认，否则停下；你动了鼠标，流程也会停下；运行结束或出错时松开所有按住的键。
- **点击前检查**。先按页面收到的鼠标位置校正坐标。点击元素时，按下前再次确认原元素仍可用且位于指针下方。目标被遮挡时，系统级输入会报错，不再改用网页脚本点击。
- **点击后核对**。如果页面报告的点击次数不足，当前步骤不会自动重试。请先核对结果，避免重复提交。重要操作建议增加检查步骤，例如确认订单号已出现。
- **验证情况**。Windows 11 上用 Chrome 159 和 Edge 159 测过 80%、100%、125%、150% 的网页缩放，以及输入、拖拽、滚轮和遮挡保护。macOS 上测过点击、输入、中文粘贴和滚轮。以上操作均在本地测试页完成。Linux 版目前只用模拟的 X 服务器测过。
- **文字**：ASCII 逐键敲。中文等没有对应按键的文字，以及超过 300 字的文本用粘贴（macOS 临时占用剪贴板，之后放回原来的文本，图片等放不回去；Windows 直接发字符，不占剪贴板；Linux 把键盘上没有的字符临时映射到空闲键码再按下，打完还原，也不占剪贴板）。中文输入法开着时字母键会被它接走：第一个键之后就能发现，取消并改用粘贴。密码框只敲键，不进剪贴板。

## 抓取接口与数据流

先 `listen`，再做触发请求的操作，然后 `waitPacket`。`types` 含 `EventSource` 时逐条收 SSE 消息（包括 fetch / XHR 的 `text/event-stream` 流），含 `WebSocket` 时逐条收发送和接收的帧：

```json
[
  { "cmd": "listen", "target": "/api/chat", "opts": { "types": "Fetch,EventSource" } },
  { "cmd": "type", "target": "#prompt", "value": "你好", "opts": { "enter": true } },
  { "cmd": "waitPacket", "value": "tokens", "opts": { "types": "EventSource", "count": 5, "pick": "choices[0].delta.content" } },
  { "cmd": "waitPacket", "value": "answer", "opts": { "types": "Fetch", "timeout": 120000 } },
  { "cmd": "stopListen" }
]
```

- 完整响应的 `body`：JSON 自动解析，`text/event-stream` 解析为事件数组 `[{event, id, data}]`，NDJSON 解析为数组；另有 `status`、`headers`、`reqHeaders`、`postData`。
- `waitPacket` 的 `count` / `fitCount` / `all` ：等 N 个、超时返回已收到的、立即取走全部；`pick` 只取内容里的某个路径（多个包取到的数组会合并，适合翻页 / 滚动加载）。
- 默认「智能」引擎用页面挂钩：读的是响应的克隆，不影响页面；不发 `postMessage`、不留全局变量，替换的函数与原生无异，停止监听后恢复。WebSocket 要在连接建立前开始监听（先 `listen` 再打开页面）；EventSource 的自定义事件名需要 `cdp` / `remote` 引擎。影响评估、限制与实测见 [ARCHITECTURE.md](docs/ARCHITECTURE.md) 第 5.6 节。

## AI 设置

设置 →「AI 模型」：

- **Anthropic Claude**：填 API Key，默认模型 `claude-opus-5-5`。
- **OpenAI / 兼容网关**：接口风格可选 **Responses**（OpenAI 推荐）或 **Chat Completions**（内部网关、DeepSeek、通义、Kimi、Ollama 等通用）。
- **视觉**：默认「仅在文本识别失败时附带截图」，也可以设为每轮都截图或关闭。
- **提示缓存**：默认开启。Claude 使用 `cache_control`；OpenAI 使用 `prompt_cache_key`，可设置缓存时长（GPT-5.5 及更早用 `prompt_cache_retention`，GPT-5.6+ 用 `prompt_cache_options.ttl`）和显式断点；Responses 可选服务端会话续接（`previous_response_id`，会在 OpenAI 存储数据，默认关闭）。
- 点「测试连接」确认可用，点「检测缓存」确认缓存真正命中（同一请求发两次，看第二次的命中 token 数）。

## 长流程：片段与工作流

1. AI 页输入完整需求，点「拆解为工作流」：AI 拆出若干片段（目标、起始页、输入、输出）和串联它们的工作流，确认后一键创建。
2. 打开每个片段，到对应页面点「AI 生成步骤」或「AI 探索并固化」，也可以手工录制 / 编辑；每个片段都能单独运行。
3. 工作流用 `call` 调用片段（`opts.args` 传参、`value` 接收输出），用 `forEach` 逐项处理、`waitUser` 等待人工、`export` 导出。
4. 「流程图」页查看整体结构（可展开片段、点击节点跳到对应步骤、复制 Mermaid）。
5. 运行中断后，面板会出现「从断点继续」，从中断的位置（含循环进度和变量）接着跑。

已经保存了一些零散的流程（录制的、AI「直接执行」后保存的、追加拼起来的）时，用编辑器菜单「⋯ → 串联 / AI 梳理流程」（流程图页和 AI 页也有入口）：

- **按顺序串联**：勾选流程、用 ↑↓ 排好顺序，直接生成工作流，不调用 AI。前一个片段的输出按名称传给后一个片段的同名参数；没有来源的参数汇总成工作流的运行参数，运行时会询问。
- **AI 梳理**：AI 通读选中的流程，去掉重复和多余的步骤，按页面 / 阶段拆成可复用的片段，把写死的关键词、账号、页数改成参数，再给出串联它们的工作流。先在 AI 页显示方案（每个片段来自哪个原流程、需要你确认的地方、结构校验结果），确认后才创建；原流程不会改动。
- AI「直接执行」的结果可以直接「保存为片段」：步骤里写入的变量自动作为输出，之后可以串联或被工作流调用。

## 超时

设置 →「执行」，也可以写在单个步骤的 opts 里：

| 设置 | 默认 | 说明 |
|---|---|---|
| 元素等待超时 `timeout` | 10 秒 | 等元素出现的最长时间 |
| 页面加载超时 `pageLoadTimeout` | 60 秒 | |
| 单步最长时间 `stepTimeout` | 2 分钟 | 任何一步超过就中止并报错；可在步骤 `opts.stepTimeout` 单独设置 |
| 整个流程最长时间 `runTimeout` | 不限 | 超过后停止运行 |
| 等待人工最长时间 `waitUserTimeout` | 10 分钟 | `waitUser` 也可用 `opts.timeout` 单独设置 |

超时的步骤会按 `retry`（重试）和 `optional`（跳过继续）处理。

## 多语言

设置 →「界面语言 · Language」选择语言，默认「自动」跟随浏览器。语言包在 `extension/i18n/<代码>.json`（`languages.json` 列出全部语言）：

- 改文案：直接编辑对应语言的 JSON；`{name}` 是占位符，`${…}` 是流程表达式，都要原样保留。
- 加语言：在 `languages.json` 加一行，复制 `en.json` 翻译成 `<代码>.json`，再运行 `npm run i18n:check`。
- 命令说明的中文原文在 `extension/lib/dsl.js`，修改后运行 `npm run i18n:sync` 同步到中文语言包，并补上其他语言的翻译。

## 本机桥接（HTTP / MCP / Python）

本机服务（bridge）是一个约 7 MB 的小程序（Go 编译，**不需要 Node / Python**），随插件提供 macOS、Windows、Linux 版本（`extension/bridge/bin/`；各系统的安装包只带本系统的那个）。它在本机 `127.0.0.1:17310` 提供 HTTP API 和 MCP 地址，插件连到它，编程工具和脚本经它操作浏览器。

1. **勾选「本机桥接」**（设置页，或开发者 API 页的按钮）：插件经 Chrome 本机消息启动服务，并自动取得端口与 token，不用手动填写。
2. **首次使用安装一次**：状态显示「本机服务未安装」时，点「下载本机服务」，再把页面上显示的命令粘贴到终端运行（macOS / Linux 用「终端」，Windows 用 PowerShell）。它会把程序放到 `~/.browserbot/bin`、登记为 Chrome 本机消息主机（Chrome / Edge / Chromium / Brave），并设为登录后自动运行；装好后页面会自动连上，不用重启浏览器。macOS 第一次运行时系统会询问是否允许「终端」访问「下载」文件夹，选择允许即可；命令没反应时，看看这个询问是否被别的窗口挡住了（选了不允许的话，到「系统设置 → 隐私与安全性 → 文件与文件夹」里为「终端」打开「下载」文件夹）。Chrome 只允许插件启动登记过的本机程序，这一步无法由插件代劳。
3. **接入编程工具**：地址固定为 `http://127.0.0.1:17310/mcp`，各系统相同，不涉及文件路径。「复制 Claude Code 接入命令」得到的是带 token 的完整命令：

```bash
claude mcp add --scope user --transport http browserbot http://127.0.0.1:17310/mcp --header "Authorization: Bearer <token>"
```

浏览器没开时，编程工具一调用，服务会先等插件重连几秒，仍没有就按记下的方式（程序路径 + 用户数据目录）打开 Chrome 并打开插件的连接页，插件连上后继续执行任务。

开发者 API 页（同一处的按钮，或编辑器菜单「⋯ → 开发者 API 与 MCP 接入」）还有：Codex、Cursor、VS Code 的配置，只能用命令启动的客户端（如 Claude Desktop）的写法（运行服务程序的 `mcp` 子命令），两份参考提示词（MCP 版、HTTP / Python 版），MCP 工具、HTTP 方法、全部命令与定位语法。把提示词粘贴到编程工具的对话开头或 CLAUDE.md / AGENTS.md，AI 就知道怎么调用和写步骤。经服务读取设置时 API Key 会显示为 `***`。

token 保存在 `~/.browserbot/token`，服务、插件、Python 客户端用的是同一个。服务程序的其它用法：`browserbot-bridge status`（查看状态）、`serve --cdp 9222`（远程 CDP 模式连接调试端口）、`uninstall`（撤销安装）。

HTTP 调用示例：

```bash
curl -s -X POST http://127.0.0.1:17310/api/runSteps -H "content-type: application/json" -H "authorization: Bearer $(cat ~/.browserbot/token)" -d '{"steps":[{"cmd":"open","target":"https://example.com"},{"cmd":"extract","target":"tag:h1","value":"title"}]}'
```

Python（仅用标准库；开发者 API 页可下载 `browserbot.py`，仓库中在 `extension/bridge/`）：

```python
from browserbot import BrowserBot          # browserbot.py 所在目录需在 sys.path 中

page = BrowserBot().page()
page.get('https://www.bing.com')
page.ele('@name=q').input('browser automation', enter=True)
rows = page.scrape('css:#b_results > li.b_algo', {'title': 'css:h2', 'link': 'css:h2 a | href'})
```

## 多个 AI 同时操作

让 AI 把做过的事存成流程：对它说「把刚才的步骤保存成 BrowserBot 流程，在 shop.com 的所有标签页运行」。它用 `browser_save_flow` 保存（可带参数、范围、定时），用 `browser_run_flow` 运行（`tabId` 一个标签页，`scope` 为 `sites` 或 `browser`）。保存后的流程在插件里，以后不用 AI 也能运行和修改。

几个编程工具（例如两个 Claude Code 会话加一个 Cursor）或脚本可以同时用同一个浏览器。为了不互相干扰，插件给正在被操作的标签页打上**操作标签**：

- **看不用标签，动要标签**：快照、读取、列出标签页谁都可以；点击、输入、跳转、运行流程前要先拿到这个标签页。别人占着时直接拒绝（不排队），错误信息说明是谁占着、多久没动了、该怎么办（用 `browser_open_tab` 开自己的标签页，或在 `browser_tabs` 里找没人占的）。
- **谁是谁**：MCP 客户端每个会话一个身份（本机服务在 initialize 时发会话号 `Mcp-Session-Id`），插件按客户端起名字，如「Claude Code #1」「Claude Code #2」；脚本用请求头 `X-BrowserBot-Agent: 名字`（或请求体里的 `agent`），Python 写 `BrowserBot(agent='名字')`；定时任务用流程名。没有身份的调用不占用，也不能操作别人占着的标签页。
- **用自己的标签页，共用一个窗口**：`browser_open_tab` 在你已经打开的窗口里开一个后台标签页，不切走你正在看的页面，标签组标题「🤖 名字」；之后不传 tabId 的调用都落在它最近操作的标签页上。它再次调用时，换成新网址接着用自己开过的那个，要同时开几个页面才传 `newTab: true`。只有输入引擎选「系统级输入」（真实鼠标只能点看得见的页面）或明确传 `newWindow: true` 时才另开窗口。运行中从它的标签页打开的新标签页、弹出窗口也归它；`switchTab` 的序号和 `last` 只数它自己的标签页，按网址找时跳过别人占着的；几个运行同时下载时按发起下载的页面分清各自的文件，分不清就报错，不去拿可能是别人的文件。
- **用完就关**：AI 自己开的标签页，在它调用 `browser_release_tab` 时一并关闭（要留给你看时传 `keep: true`）；忘了释放的，空闲 30 分钟后自动关闭（设置里可改），它再来时会被告知原因并重新打开。不是它开的标签页只释放、不关闭；你正在看的、固定的、你接管或在面板里释放过的，也不会因空闲关闭。
- **谁开的**：`browser_tabs` 的结果里，`openedBy` 是哪个 AI 开的、`openedByMe` 是不是自己开的、`idleSec` 空闲了多少秒，便于清理遗留的标签页；没有 `openedBy` 的是你自己的。
- **什么时候放开**：AI 调用 `browser_release_tab`；空闲超过设置的时间（默认 5 分钟，运行中不算空闲）；标签页关闭；AI 的会话结束（HTTP 客户端结束会话，或 stdio 客户端退出）。
- **你说了算**：侧边栏底部的标签页列表标出谁在操作（🤖 名字）；在面板里对 AI 占着的标签页点运行时先问要不要「接管并运行」，接管后 AI 只能看，直到你在「设置 → 多个 AI 同时操作」里释放。那里列出所有被占用的标签页，可以逐个释放、改空闲时间。停止 / 暂停按钮只管你自己的运行；AI 之间也只能停自己的。

这一功能需要 0.2.0 及以上的本机服务：升级插件后，按设置页的提示重新下载安装一次服务。共用窗口、用完就关从 0.2.3 起；插件更新到 0.2.3 就生效，本机服务也更新后，AI 看到的工具说明才会同步。

## 开发与测试

需要 Node.js 22+ 和 Google Chrome。

```bash
npm run dev
```

启动一个装好插件的开发用 Chrome：有界面，配置独立保存在 `~/.browserbot/chrome-dev-profile`（登录态和 AI 配置会保留），带静默参数，并开放调试端口 9222 供测试脚本使用。改完代码后运行下面的命令重新加载插件：

```bash
npm run dev:reload
```

```bash
npm test
```

端到端测试会以隔离配置启动 Chrome（不影响日常配置），加载扩展，在本地测试站点上跑用例（定位、真实输入、智能引擎、拟人操作、系统级输入（假驱动，不碰真实的鼠标键盘）、shadow / iframe、网络监听与数据流（SSE / WebSocket）、录制回放（含在真正的侧边栏里点按钮录制、录制密码后运行时输入、下载本机服务、端口被占用时的提示）、片段与断点续跑、超时、远程 CDP、bridge / MCP、多个 AI 同时操作（操作标签、接管、会话结束释放、并发下载归属）、AI 请求格式与缓存、多语言与开发者 API 页等）；AI 部分使用本地模拟服务，不消耗额度。`HEADFUL=1 npm test` 可以看到浏览器窗口，`ONLY=关键字 npm test` 只跑部分用例。

一键重启会真的关掉并重开（隔离配置的）浏览器，单独运行：

```bash
npm run test:restart
```

```bash
npm run test:real
```

在不带静默参数的 Chrome 里用默认设置运行内置演示（需要外网），检查是否跑通、有没有接管页面、有没有出现提示条。这个浏览器用 `--remote-debugging-pipe` 加载插件，`navigator.webdriver` 是 true，与你日常启动的 Chrome 不同。

修改命令表后运行 `npm run docs` 重新生成 `docs/DSL.md` 并同步中文语言包；`npm run i18n:check` 检查各语言包（`npm test` 也会执行）。

要回归测试面板冷启动，请设置 `CHROMIUM_PATH` 指向支持 `--load-extension` 的 Chromium，再运行 `npm run test:startup`。测试在临时配置中安装扩展、新建流程，然后复用同一份配置连续静默重启两次，检查流程列表和上次编辑的内容。无需安装本机服务。

本机服务的源码在 `bridge/`（Go，只用标准库）；`npm run test:bridge` 运行它的 Go 测试（同样可用 `GO=` 指定）。修改后运行 `npm run build:bridge` 重新编译各平台程序到 `extension/bridge/bin/`（需要 Go 1.22+，可用 `GO=/path/to/go` 指定）；`npm run bridge` 在仓库里直接运行当前平台的服务。

打包：`npm run pack` 生成 `dist/browserbot-extension-<版本>-<日期>-mac.zip`、`-win.zip`、`-linux.zip`，每个只带该系统的服务程序（先 `npm run build:bridge`；压缩用 macOS / Linux 自带的 `zip` 命令）。

## 目录

```
extension/            Chrome 插件（直接加载此目录）
  background.js       统一 API、运行调度、录制 / 拾取、定时任务、工作流落地、演示管理
  lib/                runner 执行器 · cdp 驱动 · ai · dsl 命令表 · expr 表达式 · store · bridge · tabtags 操作标签 · examples 演示
  content/            定位引擎、DOM 动作、录制器、拾取器、网络挂钩
  ui/                 侧边栏 / 标签页编辑器、开发者 API 页（devapi.html）
  i18n/               多语言：i18n.js、languages.json、各语言语言包
  _locales/           扩展名称与说明的多语言（Chrome 规范）
  bridge/             本机服务各平台程序（bin/）与 Python 客户端 browserbot.py
bridge/               本机服务源码（Go）：HTTP API、MCP、本机消息主机、安装、按需打开浏览器、远程 CDP
tools/                开发浏览器、Chrome 启动脚本、服务程序编译与打包、图标与文档生成
tests/                端到端测试、真实网站测试、测试站点、模拟模型服务
docs/                 架构设计、DSL 参考
```

## 参与贡献

欢迎提交 Issue 和 Pull Request，做法见 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题见 [SECURITY.md](SECURITY.md)。

## 鸣谢

BrowserBot 的代码独立实现。设计时参考过下面这些项目的公开文档和思路，在此感谢：

- [DrissionPage](https://github.com/g1879/DrissionPage)：定位语法、网络监听的用法、Python 接口的写法
- [UI.Vision](https://github.com/A9T9/RPA)：命令表与录制、系统级输入的思路；BrowserBot 可以导入它的宏（JSON）
- [Playwright MCP](https://github.com/microsoft/playwright-mcp)：经连接页唤起浏览器插件的做法

这些项目与 BrowserBot 没有隶属关系，名称归各自所有者。

## 协议

[MIT](LICENSE)。请只在你有权操作的账号和网站上使用，并遵守网站的服务条款。
