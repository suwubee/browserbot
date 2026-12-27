# BrowserBot 流程 DSL 参考

> 本文件由 `node tools/gen-dsl-doc.mjs` 根据 `extension/lib/dsl.js` 的命令表自动生成，请勿手改。

## 流程结构

```json
{
  "id": "f_xxx",
  "name": "流程名",
  "desc": "说明",
  "kind": "segment | workflow（可选）",
  "goal": "片段目标（可选）",
  "startUrl": "片段起始页（可选）",
  "params": [
    {
      "name": "keyword",
      "desc": "关键词",
      "default": "耳机"
    }
  ],
  "outputs": [
    {
      "name": "items",
      "desc": "商品数组"
    }
  ],
  "vars": {
    "pages": 3
  },
  "settings": {
    "engine": "cdp",
    "timeout": 10000
  },
  "schedule": {
    "enabled": false,
    "mode": "interval | daily",
    "every": 60,
    "at": "09:00"
  },
  "steps": [
    {
      "cmd": "click",
      "target": "text=登录",
      "value": "",
      "opts": {
        "timeout": 5000,
        "optional": true
      },
      "targets": [
        "#login"
      ],
      "comment": "说明"
    }
  ]
}
```

- `target`：定位或命令参数；`value`：值；`opts`：选项；`targets`：备选定位（主定位失败时依次尝试）。
- 通用选项（所有命令）：`timeout`（等待元素，毫秒）、`stepTimeout`（本步最长时间，毫秒，超时即中止）、`optional`（失败跳过）、`retry`（重试次数）、`index`（第几个匹配，1 起，负数倒数）、`frame`（跨域 iframe 的 URL 片段）、`engine`（`cdp` / `remote` / `dom`）。
- 字符串中用 `${表达式}` 插值；`set` 的 value 以 `=` 开头时按表达式求值；`if` / `while` / `elseIf` 的 value 是表达式。

## 命令

### 导航

| 命令 | 说明 | target | value | opts |
|---|---|---|---|---|
| `open` | 在当前标签页打开网址 | URL |  | `newTab` 是否在新标签打开 |
| `back` | 后退 |  |  |  |
| `forward` | 前进 |  |  |  |
| `reload` | 刷新 |  |  |  |
| `newTab` | 新建标签页并切换过去 | URL(可选) |  |  |
| `switchTab` | 切换到指定标签页 | 序号(从1起) / URL 片段 / 标题片段 |  |  |
| `closeTab` | 关闭当前标签页并回到上一个 |  |  |  |
| `waitUrl` | 等待地址栏匹配 |  | URL 片段或 /正则/ |  |

### 交互

| 命令 | 说明 | target | value | opts |
|---|---|---|---|---|
| `click` | 点击 | 定位 |  | `button` left\|right\|middle<br>`offset` [x,y] 相对元素左上角<br>`force` 被遮挡时也强制点击<br>`waitNav` 点击后等待页面跳转完成 |
| `dblclick` | 双击 | 定位 |  |  |
| `rightClick` | 右键 | 定位 |  |  |
| `hover` | 鼠标悬停 | 定位 |  |  |
| `type` | 输入文本（默认先清空） | 定位 | 文本 | `clear` 默认 true<br>`enter` 输入后回车<br>`delay` 每个字符间隔 ms |
| `press` | 按键或组合键 | 定位(可选，先聚焦) | 按键，如 Enter / Tab / Escape / Mod+A / Shift+Tab |  |
| `select` | 选择下拉选项 | <select> 定位 | 选项文本或 value |  |
| `check` | 勾选复选框/单选框（已勾选则跳过） | 定位 |  |  |
| `uncheck` | 取消勾选 | 定位 |  |  |
| `scroll` | 滚动页面，或把元素滚到可见 | 定位(可选) | top / bottom / 像素(+下 -上) |  |
| `drag` | 拖拽（需 cdp 引擎） | 起点定位 | 终点定位 |  |
| `upload` | 选择上传文件（CDP），无需先点击 | 文件输入框、关联标签或上传按钮 | 本机绝对路径或路径数组，面板留空可选文件 | `success` 自动上传后出现的成功提示定位，省略时仅选择文件<br>`failure` 与 success 配合，出现该提示即报错 |

### 等待/断言

| 命令 | 说明 | target | value | opts |
|---|---|---|---|---|
| `wait` | 固定等待 |  | 毫秒 |  |
| `waitFor` | 等待元素达到某状态 | 定位 | visible\|hidden\|attached\|detached\|enabled |  |
| `assert` | 断言，失败即报错 | 定位(可选) | 包含文本 或 =表达式 |  |
| `waitUser` | 暂停并等待人工处理（验证码、扫码登录等），在面板点「继续」后接着执行 |  | 提示文字 |  |

### 数据

| 命令 | 说明 | target | value | opts |
|---|---|---|---|---|
| `extract` | 提取元素数据到变量 | 定位 | 变量名 | `prop` text\|html\|value\|href\|src\|@属性名\|count\|table<br>`all` 提取所有匹配为数组 |
| `scrape` | 批量抓取列表为对象数组 | 列表项定位 | 变量名 | `fields` {字段: "子定位 \| 属性"}；"\| @data-id" 取列表项自身属性；也可写 {loc, prop, match: 正则}<br>`limit` 最多条数<br>`append` 追加到已有数组(翻页用) |
| `set` | 设置变量 | 变量名 | 值；以 = 开头为表达式，如 =count+1 |  |
| `eval` | 在页面执行 JS | 变量名(可选) | JS 代码（页面主环境执行，可 return） |  |
| `log` | 输出日志 |  | 文本，可含 ${变量} |  |
| `screenshot` | 截图 | 定位(可选，截元素) | 变量名 或 文件名.png |  |
| `export` | 导出数据并下载 | 变量名 | 文件名.csv / .json |  |
| `request` | 发请求，结果存入变量；默认在页面环境发出（自动带当前登录态 cookie） | URL | 变量名 | `method` GET\|POST…<br>`headers` {}<br>`body` 字符串或对象(自动 JSON)<br>`type` json\|text，默认自动<br>`via` page（默认）\| extension：从插件后台发出，不受页面跨域限制，用于钉钉/飞书等 webhook |
| `saveVar` | 持久保存一个值，跨运行保留（如上次的粉丝数） | 名称 | 值；以 = 开头为表达式 |  |
| `loadVar` | 读取持久保存的值，不存在时为 null | 名称 | 读入的变量名(默认同名) |  |
| `appendData` | 向持久数据集追加一行（自动加 time 列），在「日志 / 数据」页查看和导出 | 数据集名称 | 一行数据，如 ={followers: n} | `max` 最多保留行数，默认 10000 |
| `notify` | 发送系统通知（如监控到变化时） | 标题 | 内容 |  |
| `cookies` | 读取当前网站的 cookies（数组） |  | 变量名 | `url` 指定网址，默认当前页 |
| `download` | 下载文件并等待完成，结果在 $download | URL 或 元素定位(取 href/src) | 保存文件名(可选) |  |
| `waitDownload` | 等待本次运行中由点击等触发的下一个下载完成 |  | 变量名(默认 $download) | `timeout` 默认 60000 |

### 网络

| 命令 | 说明 | target | value | opts |
|---|---|---|---|---|
| `listen` | 开始监听网络（先监听，再做触发请求的操作） | URL 片段或 /正则/（空=全部） |  | `method` GET\|POST<br>`types` 默认 XHR,Fetch 的完整响应；EventSource：逐条收 SSE 消息（含 fetch / XHR 的 text/event-stream 流）；WebSocket：逐条收发送和接收的帧；Document 等其他类型需 CDP |
| `waitPacket` | 等待匹配的数据包。完整响应：url / method / status / headers / reqHeaders / postData / body（JSON 自动解析，SSE 解析为事件数组，NDJSON 解析为数组）；SSE 消息与 WebSocket 帧：type / event / dir / data | URL 片段(可选) | 变量名 | `count` 等 N 个，结果为数组<br>`all` 立即取走已收到的全部匹配包（数组，可为空）<br>`fitCount` false：超时不报错，返回已收到的<br>`pick` 只取内容（body / data）中的路径，如 data.items；多个包各取到数组时合并为一个数组<br>`types` 只要某类包，如 EventSource<br>`timeout` 默认 15000 |
| `stopListen` | 停止监听（智能引擎下页面恢复原生的 fetch / XHR 等） |  |  |  |
| `dialog` | 设置 alert/confirm/prompt 的自动处理方式 |  | accept\|dismiss | `text` prompt 输入内容 |
| `initJs` | 之后每次加载页面时，在页面自身脚本之前注入执行（需 cdp） |  | JS 代码 |  |

### 流程控制

| 命令 | 说明 | target | value | opts |
|---|---|---|---|---|
| `if` | 条件开始 |  | 表达式 |  |
| `elseIf` | 否则如果 |  | 表达式 |  |
| `else` | 否则 |  |  |  |
| `while` | 循环（条件为真时） |  | 表达式 | `max` 最大循环次数，默认 1000 |
| `forEach` | 遍历数组 | 数组变量名或 =表达式 | 每项的变量名(默认 item) |  |
| `repeat` | 重复 N 次（$index 从 0 起） |  | 次数 |  |
| `end` | 结束 if / while / forEach / repeat |  |  |  |
| `break` | 跳出循环 |  |  |  |
| `continue` | 进入下一轮循环 |  |  |  |
| `call` | 调用另一个流程或片段；片段声明了参数/输出时在独立作用域运行 | 流程 / 片段名称 | 接收输出的变量名(可选) | `args` {参数名: 值或 ${变量}} |
| `comment` | 注释行，不执行 |  | 备注 |  |

### AI

| 命令 | 说明 | target | value | opts |
|---|---|---|---|---|
| `ai` | AI 观察页面并自主完成该指令 |  | 自然语言指令 | `maxSteps` 最多动作数，默认 10 |
| `aiExtract` | AI 按描述从页面抽取结构化数据 | 范围定位(可选) | 变量名 | `instruction` 要抽取什么<br>`schema` 期望的 JSON 结构示例 |
| `aiClick` | AI 根据描述找到元素并点击（开启视觉时可识别 canvas/图片按钮） |  | 元素描述，如“右上角的购物车图标” |  |

## 定位语法

```
定位语法（支持 shadow-root、同源及跨域 iframe）
  #id            id 等于（#:x 包含, #^x 开头, #$x 结尾）
  .cls           含有该 class
  @attr=v        属性等于；@attr:v 包含；@attr^v 开头；@attr$v 结尾；@attr 存在
  @@a=1@@b=2     多条件且；@|a=1@|b=2 或；@!a=1 非
  text=登录      文本完全等于；text:登录 包含；text^ 开头；text$ 结尾
  登录           无前缀 = 文本包含（同 text:）；明显的 CSS 写法（如 div.item > a）先按 CSS 匹配，匹配不到再按文本
  tag:button@@text():提交@@class:primary   标签 + 条件
  role:button@name=提交                     ARIA 角色 + 可访问名称
  css:div.list > a   CSS 选择器（c: 也可）
  xpath://a[1]       XPath（x: 也可，以 / 开头自动识别）
  A >> B             链式：在 A 内找 B；A 为 iframe 时进入其文档
  #frame >> #submit  优先查主页面，再查可见子页面。多个 iframe 匹配时使用快照中的完整路径
  A >> nth=2         取第 2 个（-1 为最后一个）
  A >> parent / parent=2 / next / prev / child=1 / children   相对定位：父级、后/前一个兄弟、子元素
  ref:12             AI 快照中的元素编号（仅当次会话有效）
```

## 表达式

安全子集（不使用 eval）：字面量、变量、成员访问 `a.b` / `a[0]`、算术、比较、`&&` `||` `!` `??`、三元、数组 / 对象字面量、白名单字符串 / 数组方法（`includes`、`startsWith`、`slice`、`split`、`join`、`replace` 等）。

内置函数：`csv()`、`encode()`、`decode()`、`count()`、`len()`、`int()`、`float()`、`num()`、`str()`、`trim()`、`lower()`、`upper()`、`contains()`、`match()`、`test()`、`replace()`、`split()`、`join()`、`keys()`、`json()`、`parseJson()`、`round()`、`min()`、`max()`、`abs()`、`random()`、`randInt()`、`now()`、`date()`、`isEmpty()`、`first()`、`last()`、`pluck()`、`unique()`、`concat()`、`slice()`

内置变量：`$url`、`$title`、`$tabId`、`$index`（循环序号）、`$error`（最近错误）、`$dialog`（最近对话框文字）、`$download`（最近下载）、`$ai`（AI 代理结果）、`$aiUsage`、`$runId`。

## 兼容别名

导入宏文件或沿用其它常见叫法时自动转换：

`get` → `open`，`input` → `type`，`sendKeys` → `press`，`clickAndWait` → `click`，`mouseOver` → `hover`，`pause` → `wait`，`waitForElementVisible` → `waitFor`，`waitForElementPresent` → `waitFor`，`storeText` → `extract`，`storeAttribute` → `extract`，`store` → `set`，`executeScript` → `eval`，`echo` → `log`，`selectFrame` → `comment`，`elseif` → `elseIf`，`endIf` → `end`，`endWhile` → `end`，`times` → `repeat`，`captureScreenshot` → `screenshot`，`#` → `comment`

宏的定位前缀自动转换：`id=` → `#`，`name=` → `@name=`，`css=` → `css:`，`xpath=` → `xpath:`，`linkText=` → `tag:a@text()=`。
