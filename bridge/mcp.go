package main

// MCP：JSON-RPC 2.0。HTTP（Streamable HTTP，POST /mcp，返回 JSON）供编程工具用地址接入；
// stdio（browserbot-bridge mcp）供只能用命令启动的客户端，它把消息转发给本机服务。

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

const mcpInstructions = "通过用户已登录的真实 Chrome 执行浏览器自动化。先 browser_snapshot 观察，再 browser_run_steps 操作；可复用的操作用 browser_save_flow 保存为流程。浏览器没打开时本服务会自动打开它。\n" +
	"可能有多个 AI 同时使用这个浏览器：你操作（点击、输入、运行）过的标签页会标记为你在用，别的 AI 只能看不能操作，反过来也一样。" +
	"要开始一项新任务时先用 browser_open_tab 打开你自己的标签页（在已有窗口的后台打开，不打断用户），整个任务一直用它；工具不传 tabId 时用你自己的标签页。遇到「正由别的 AI 操作」时换一个标签页，不要反复重试。用完调用 browser_release_tab，你自己开的标签页会一并关闭。"

// 命令表与定位语法：插件连接时发来（hello 或本机消息），缓存在 ~/.browserbot/docs.json
type docSet struct {
	Spec     string `json:"spec"`
	Locators string `json:"locators"`
}

var docsCache struct {
	sync.Mutex
	mod time.Time
	d   docSet
}

func loadDocs() docSet {
	docsCache.Lock()
	defer docsCache.Unlock()
	fi, err := os.Stat(dataPath("docs.json"))
	if err != nil {
		return docsCache.d
	}
	if !fi.ModTime().Equal(docsCache.mod) {
		var d docSet
		if b, err := os.ReadFile(dataPath("docs.json")); err == nil && json.Unmarshal(b, &d) == nil {
			docsCache.d, docsCache.mod = d, fi.ModTime()
		}
	}
	return docsCache.d
}

func saveDocs(raw json.RawMessage) {
	var d docSet
	if json.Unmarshal(raw, &d) != nil || d.Spec == "" {
		return
	}
	if cur := loadDocs(); cur == d {
		return
	}
	b, _ := json.Marshal(d)
	_ = writeFileAtomic(dataPath("docs.json"), b, 0o600)
}

func obj(props map[string]any, required ...string) map[string]any {
	o := map[string]any{"type": "object", "properties": props}
	if len(required) > 0 {
		o["required"] = required
	}
	return o
}

func (s *service) tools() []map[string]any {
	d := loadDocs()
	spec, loc := d.Spec, d.Locators
	if spec == "" {
		spec = "（插件还没连上过本服务，完整命令表暂缺。常用：open、click、type、press、select、scroll、waitFor、wait、extract、scrape、set、if / else / end、forEach、repeat、listen、waitPacket、export、call；完整说明见插件的开发者 API 页）"
	}
	tab := map[string]any{"type": "number", "description": "标签页 ID。省略时用你正在操作的标签页（browser_open_tab 打开的或最近操作过的）；你还没有时用当前活动标签页"}
	id := map[string]any{"type": "string", "description": "流程 id 或名称"}
	return []map[string]any{
		{"name": "browser_snapshot", "description": "获取页面和可见 iframe 的文本和控件。用 ref 操作本次快照中的元素，保存流程时使用含 iframe 路径的完整 loc。上传文件请直接用 upload 并传用户指定的本机绝对路径。",
			"inputSchema": obj(map[string]any{"tabId": tab,
				"frame":    map[string]any{"type": "string", "description": "只查看一个 iframe，填写唯一匹配其 URL 的片段。同网址的多个框架请省略此项，用完整 loc 区分。"},
				"maxItems": map[string]any{"type": "integer", "minimum": 0, "maximum": 200, "description": "最多列出的控件数量，默认 200。0 只取文本。"}})},
		{"name": "browser_run_steps", "description": "在用户真实浏览器中执行一组 BrowserBot 步骤（自动等待元素；输入方式由插件设置里的引擎决定）。返回 ok / error / vars（extract、scrape 等写入的变量）。\n步骤格式：{\"cmd\": \"...\", \"target\": \"...\", \"value\": \"...\", \"opts\": {}}。target 可用快照里的 ref:N（仅当次快照有效）或 loc。listen 与 waitPacket 请放在同一次调用中。\n\n命令：\n" + spec + "\n\n" + loc,
			"inputSchema": obj(map[string]any{"steps": map[string]any{"type": "array", "items": map[string]any{"type": "object"}, "description": "步骤数组"}, "tabId": tab, "vars": map[string]any{"type": "object", "description": "初始变量"}}, "steps")},
		{"name": "browser_list_flows", "description": "列出插件中已保存的自动化流程（id、名称、步骤数、输入参数 params）。", "inputSchema": obj(map[string]any{})},
		{"name": "browser_get_flow", "description": "读取一个已保存流程的完整 JSON。", "inputSchema": obj(map[string]any{"id": id}, "id")},
		{"name": "browser_save_flow", "description": "把一组步骤保存为插件里独立的自动化流程（新建；带已有的 id 则覆盖），之后用户不用 AI 也能在插件里查看、修改、运行、定时。建议先用 browser_run_steps 跑通再保存；定位用快照里的 loc，不要用 ref:N。\n" +
			"flow: {id?, name, desc?, steps, params?, scope?, schedule?, vars?}\n" +
			"- params：每次运行要填的输入 [{name, desc?, default?, secret?}]，步骤里写 ${name}；密码用 secret: true，不要把真实密码写进步骤\n" +
			"- scope：运行范围。省略 = 一个标签页；{\"type\": \"sites\", \"sites\": [\"example.com\", \"shop.com/orders*\"]} = 已打开的匹配网站的标签页；{\"type\": \"browser\"} = 整个浏览器所有网页标签页。有范围时步骤不要以 open 开头，流程会在每个标签页的当前页面上各运行一次\n" +
			"- schedule：定时运行 {\"enabled\": true, \"mode\": \"interval\", \"every\": 分钟} 或 {\"enabled\": true, \"mode\": \"daily\", \"at\": \"09:00\"}，只在用户要求定时时设置\n" +
			"返回的 issues 是流程里需要改正的问题。",
			"inputSchema": obj(map[string]any{"flow": map[string]any{"type": "object", "properties": map[string]any{
				"id": map[string]any{"type": "string"}, "name": map[string]any{"type": "string"}, "desc": map[string]any{"type": "string"},
				"steps":    map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
				"params":   map[string]any{"type": "array", "items": map[string]any{"type": "object"}},
				"scope":    map[string]any{"type": "object"},
				"schedule": map[string]any{"type": "object"},
				"vars":     map[string]any{"type": "object"},
			}, "required": []string{"name", "steps"}}}, "flow")},
		{"name": "browser_run_flow", "description": "运行一个已保存的流程并等待结束，返回结果变量。vars 传流程的输入参数（browser_list_flows 里的 params），例如录制的登录流程要传 password。\n" +
			"在哪里运行：传 tabId 只在那个标签页；传 scope 按范围依次在多个标签页各运行一次（sites 匹配网站，browser 整个浏览器），返回每个标签页的结果 results 和跳过的 skipped；都不传时用流程自己保存的范围。会动到用户其它标签页，用户要求时才用 browser。",
			"inputSchema": obj(map[string]any{"id": id, "vars": map[string]any{"type": "object"}, "tabId": map[string]any{"type": "number", "description": "只在这个标签页运行"},
				"scope": map[string]any{"type": "string", "enum": []string{"tab", "sites", "browser"}, "description": "运行范围：tab 一个标签页（你正在操作的）、sites 匹配 sites 的标签页、browser 所有网页标签页。省略时用流程保存的范围"},
				"sites": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "scope 为 sites 时的网站，如 example.com（含子域名）、shop.com/orders*"}}, "id")},
		{"name": "browser_screenshot", "description": "截取标签页截图（PNG）。", "inputSchema": obj(map[string]any{"tabId": tab, "full": map[string]any{"type": "boolean", "description": "整页截图"}})},
		{"name": "browser_tabs", "description": "列出浏览器中的网页标签页。被占用的标签页带 owner（正在操作它的 AI）和 mine（是不是你）：别人占用的只能看（快照、截图），不能操作。openedBy 是打开它的 AI（openedByMe：是不是你），没有 openedBy 的是用户自己的标签页，不要关闭。idleSec 是空闲了多少秒。", "inputSchema": obj(map[string]any{})},
		{"name": "browser_open_tab", "description": "打开你自己的标签页并标记为你在操作，返回 tabId。开始一项新任务时先用它，之后其它工具不传 tabId 就用这个标签页。默认在已有窗口的后台打开，不打断用户；你已经开过一个时，把它换成新网址接着用（返回 reused: true），不会越开越多。",
			"inputSchema": obj(map[string]any{"url": map[string]any{"type": "string", "description": "要打开的网址，省略则为空白页"},
				"newTab":    map[string]any{"type": "boolean", "description": "true 时再开一个，不复用你已经开的（要同时用两个页面、或几个子任务并行时）"},
				"newWindow": map[string]any{"type": "boolean", "description": "true 时放在你自己的窗口。一般不用传：只有插件设置为系统级输入（要点看得见的页面）时才默认新开窗口"}})},
		{"name": "browser_release_tab", "description": "用完标签页时释放它，让别的 AI 可以操作；你用 browser_open_tab 开的会一并关闭，用户自己的标签页只释放、不关闭。省略 tabId 则释放你占用的全部标签页（几个子任务并行时请传 tabId，只释放自己的）。返回 released 和 closed。空闲一段时间（默认 5 分钟）也会自动释放，你自己开的空闲更久（默认 30 分钟）后自动关闭。",
			"inputSchema": obj(map[string]any{"tabId": map[string]any{"type": "number"},
				"keep": map[string]any{"type": "boolean", "description": "true 时只释放、不关闭：把页面留给用户看"}})},
	}
}

func textContent(t string) map[string]any {
	return map[string]any{"content": []any{map[string]any{"type": "text", "text": t}}}
}

func indentJSON(raw json.RawMessage) string {
	var b bytes.Buffer
	if json.Indent(&b, raw, "", "  ") != nil {
		return string(raw)
	}
	return b.String()
}

// 运行结果：去掉内置变量，ok 为 false 时标记 isError
func runResult(raw json.RawMessage) map[string]any {
	var r struct {
		OK    bool                       `json:"ok"`
		Error string                     `json:"error"`
		Vars  map[string]json.RawMessage `json:"vars"`
		Batch bool                       `json:"batch"`
	}
	_ = json.Unmarshal(raw, &r)
	if r.Batch { // 按范围运行：每个标签页一份结果
		res := textContent(indentJSON(raw))
		res["isError"] = !r.OK
		return res
	}
	out := struct {
		OK    bool                       `json:"ok"`
		Error string                     `json:"error,omitempty"`
		Vars  map[string]json.RawMessage `json:"vars"`
	}{OK: r.OK, Error: r.Error, Vars: map[string]json.RawMessage{}}
	for k, v := range r.Vars {
		if k != "$runId" && k != "$tabId" {
			out.Vars[k] = v
		}
	}
	b, _ := json.MarshalIndent(out, "", "  ")
	res := textContent(string(b))
	res["isError"] = !r.OK
	return res
}

// agent：调用者（MCP 会话）的身份，插件据此判断标签页是不是它在操作；nil 表示客户端不支持会话号
func (s *service) runTool(name string, a map[string]json.RawMessage, agent map[string]any) (map[string]any, error) {
	pick := func(keys ...string) map[string]any {
		m := map[string]any{}
		for _, k := range keys {
			if v, ok := a[k]; ok && string(v) != "null" {
				m[k] = v
			}
		}
		if agent != nil {
			m["agent"] = agent
		}
		return m
	}
	// 新工具调用旧插件时，插件不认识这个方法：提示更新插件
	newer := func(err error, method string) error {
		if err != nil && strings.Contains(err.Error(), method) {
			return fmt.Errorf("%v（插件版本过旧：请把 BrowserBot 插件更新到 0.2.0 或更高）", err)
		}
		return err
	}
	const long = 10 * time.Minute
	switch name {
	case "browser_snapshot":
		p := pick("tabId", "frame", "maxItems")
		p["format"] = "text" // 由插件排版成文本
		r, err := s.call("snapshot", p, long)
		if err != nil {
			return nil, err
		}
		var t string
		if json.Unmarshal(r, &t) == nil {
			return textContent(t), nil
		}
		return textContent(indentJSON(r)), nil
	case "browser_run_steps":
		r, err := s.call("runSteps", pick("steps", "tabId", "vars"), long)
		if err != nil {
			return nil, err
		}
		return runResult(r), nil
	case "browser_list_flows", "browser_tabs":
		method := map[string]string{"browser_list_flows": "listFlows", "browser_tabs": "tabs"}[name]
		r, err := s.call(method, pick(), long)
		if err != nil {
			return nil, err
		}
		return textContent(indentJSON(r)), nil
	case "browser_get_flow":
		r, err := s.call("getFlow", pick("id"), long)
		if err != nil {
			return nil, err
		}
		return textContent(indentJSON(r)), nil
	case "browser_save_flow":
		r, err := s.call("saveFlow", pick("flow"), long)
		if err != nil {
			return nil, err
		}
		var f struct {
			ID     string            `json:"id"`
			Name   string            `json:"name"`
			Steps  []json.RawMessage `json:"steps"`
			Scope  json.RawMessage   `json:"scope"`
			Issues []string          `json:"issues"`
		}
		_ = json.Unmarshal(r, &f)
		out := map[string]any{"saved": true, "id": f.ID, "name": f.Name, "steps": len(f.Steps)}
		if len(f.Scope) > 0 {
			out["scope"] = f.Scope
		}
		if len(f.Issues) > 0 {
			out["issues"] = f.Issues
		}
		b, _ := json.MarshalIndent(out, "", "  ")
		return textContent(string(b)), nil
	case "browser_run_flow":
		p := pick("vars", "tabId", "scope", "sites")
		p["flowId"], p["wait"] = a["id"], true
		r, err := s.call("run", p, long)
		if err != nil {
			return nil, err
		}
		return runResult(r), nil
	case "browser_screenshot":
		r, err := s.call("screenshot", pick("tabId", "full"), long)
		if err != nil {
			return nil, err
		}
		var x struct {
			URL string `json:"url"`
		}
		_ = json.Unmarshal(r, &x)
		return map[string]any{"content": []any{map[string]any{"type": "image", "data": x.URL[strings.Index(x.URL, ",")+1:], "mimeType": "image/png"}}}, nil
	case "browser_open_tab":
		r, err := s.call("openTab", pick("url", "newWindow", "newTab"), long)
		if err != nil {
			return nil, newer(err, "openTab")
		}
		return textContent(indentJSON(r)), nil
	case "browser_release_tab":
		r, err := s.call("releaseTab", pick("tabId", "keep"), long)
		if err != nil {
			return nil, newer(err, "releaseTab")
		}
		return textContent(indentJSON(r)), nil
	}
	return nil, fmt.Errorf("未知工具 %s", name)
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

// 处理一条 JSON-RPC 消息；通知（没有 id）返回 nil。c 是这条消息所在的会话（initialize 时新建）
func (s *service) handleMcp(raw []byte, c *mcpCtx) []byte {
	var req struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": nil, "error": rpcError{-32700, "Parse error"}})
		return b
	}
	if len(req.ID) == 0 || string(req.ID) == "null" || req.Method == "" {
		return nil
	}
	resp := map[string]any{"jsonrpc": "2.0", "id": req.ID}
	switch req.Method {
	case "initialize":
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
			ClientInfo      struct {
				Name string `json:"name"`
			} `json:"clientInfo"`
		}
		_ = json.Unmarshal(req.Params, &p)
		if p.ProtocolVersion == "" {
			p.ProtocolVersion = "2025-06-18"
		}
		c.session = s.sessions.create(p.ClientInfo.Name)
		c.created = c.session.ID
		resp["result"] = map[string]any{
			"protocolVersion": p.ProtocolVersion, "capabilities": map[string]any{"tools": map[string]any{}},
			"serverInfo": map[string]any{"name": "browserbot", "version": version}, "instructions": mcpInstructions,
		}
	case "ping":
		resp["result"] = map[string]any{}
	case "tools/list":
		resp["result"] = map[string]any{"tools": s.tools()}
	case "tools/call":
		var p struct {
			Name      string                     `json:"name"`
			Arguments map[string]json.RawMessage `json:"arguments"`
		}
		_ = json.Unmarshal(req.Params, &p)
		res, err := s.runTool(p.Name, p.Arguments, c.session.agent())
		if err != nil {
			res = textContent("错误：" + err.Error())
			res["isError"] = true
		}
		resp["result"] = res
	default:
		resp["error"] = rpcError{-32601, "Method not found: " + req.Method}
	}
	b, _ := json.Marshal(resp)
	return b
}

// Streamable HTTP：POST 一条或一批 JSON-RPC 消息，直接返回 JSON；只有通知时返回 202。不提供服务端推送流（GET 返回 405）。
// initialize 的响应头带 Mcp-Session-Id，客户端之后每次请求带上；DELETE 结束会话（插件释放这个 AI 占用的标签页）
func (s *service) handleMcpHTTP(w http.ResponseWriter, r *http.Request) {
	sid := r.Header.Get("Mcp-Session-Id")
	if r.Method == http.MethodDelete {
		if !validSessionID(sid) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 Mcp-Session-Id"})
			return
		}
		s.sessions.remove(sid)
		go s.releaseAgent(sid)
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", "POST, DELETE")
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	c := &mcpCtx{}
	if validSessionID(sid) {
		c.session = s.sessions.get(sid)
	}
	reply := func(code int, b []byte) {
		if c.created != "" {
			w.Header().Set("Mcp-Session-Id", c.created)
		}
		if b == nil {
			w.WriteHeader(code)
			return
		}
		writeRaw(w, code, b)
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 20<<20))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	body = bytes.TrimSpace(body)
	if len(body) > 0 && body[0] == '[' {
		var batch []json.RawMessage
		if json.Unmarshal(body, &batch) != nil {
			reply(http.StatusBadRequest, s.handleMcp([]byte("{"), c))
			return
		}
		var out []json.RawMessage
		for _, m := range batch {
			if b := s.handleMcp(m, c); b != nil {
				out = append(out, b)
			}
		}
		if len(out) == 0 {
			reply(http.StatusAccepted, nil)
			return
		}
		b, _ := json.Marshal(out)
		reply(http.StatusOK, b)
		return
	}
	b := s.handleMcp(body, c)
	if b == nil {
		reply(http.StatusAccepted, nil)
		return
	}
	reply(http.StatusOK, b)
}

// ---------- stdio：转发给本机服务（没运行就先在后台启动，启动不了就在本进程内运行） ----------
func runMcpStdio(c cli) {
	port := resolvePort(c)
	token, _ := resolveToken(c)
	base := fmt.Sprintf("http://127.0.0.1:%d", port)
	var local *service
	if ok, _ := probe(port, token); !ok {
		if _, err := ensureService(port, token); err != nil {
			logf("后台服务启动失败（%v），改为在本进程内运行", err)
			local = newService(port, token, c.str("cdp", envOr("BROWSERBOT_CDP", "9222")))
			if ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port)); err == nil {
				go func() { _ = http.Serve(ln, local) }()
			}
		}
	}
	client := &http.Client{}
	// 会话号：initialize 的回复里拿到，之后每条消息带上；本进程内运行时直接保存会话
	var sessMu sync.Mutex
	var sessID string
	var localSess *mcpSession
	var outMu sync.Mutex
	out := bufio.NewWriter(os.Stdout)
	write := func(b []byte) {
		outMu.Lock()
		defer outMu.Unlock()
		_, _ = out.Write(b)
		_ = out.WriteByte('\n')
		_ = out.Flush()
	}
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	var inflight sync.WaitGroup
	for {
		line, err := in.ReadBytes('\n')
		if msg := bytes.TrimSpace(line); len(msg) > 0 {
			msg = append([]byte(nil), msg...)
			inflight.Add(1)
			go func() {
				defer inflight.Done()
				var resp []byte
				if local != nil {
					sessMu.Lock()
					c := &mcpCtx{session: localSess}
					sessMu.Unlock()
					resp = local.handleMcp(msg, c)
					if c.created != "" {
						sessMu.Lock()
						localSess = c.session
						sessMu.Unlock()
					}
				} else {
					sessMu.Lock()
					sid := sessID
					sessMu.Unlock()
					var got string
					resp, got = forwardMcp(client, base, token, sid, msg)
					if got != "" {
						sessMu.Lock()
						sessID = got
						sessMu.Unlock()
					}
				}
				if len(resp) > 0 {
					write(resp)
				}
			}()
		}
		if err != nil {
			// 客户端退出：等手上的请求处理完，再结束会话，插件随即释放这个 AI 占用的标签页
			inflight.Wait()
			sessMu.Lock()
			sid, ls := sessID, localSess
			sessMu.Unlock()
			if sid != "" {
				endMcpSession(client, base, token, sid)
			}
			if local != nil && ls != nil {
				local.releaseAgent(ls.ID)
			}
			os.Exit(0)
		}
	}
}

func endMcpSession(client *http.Client, base, token, sid string) {
	req, _ := http.NewRequest(http.MethodDelete, base+"/mcp", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Mcp-Session-Id", sid)
	ctx := &http.Client{Timeout: 5 * time.Second, Transport: client.Transport}
	if resp, err := ctx.Do(req); err == nil {
		resp.Body.Close()
	}
}

// 转发一条消息；sid 是已有的会话号，返回回复和服务新发的会话号（initialize 时）
func forwardMcp(client *http.Client, base, token, sid string, msg []byte) ([]byte, string) {
	fail := func(text string) []byte {
		var req struct {
			ID json.RawMessage `json:"id"`
		}
		if json.Unmarshal(msg, &req) != nil || len(req.ID) == 0 {
			return nil
		}
		b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": rpcError{-32603, text}})
		return b
	}
	req, _ := http.NewRequest(http.MethodPost, base+"/mcp", bytes.NewReader(msg))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("Authorization", "Bearer "+token)
	if sid != "" {
		req.Header.Set("Mcp-Session-Id", sid)
	}
	resp, err := client.Do(req)
	if err != nil {
		return fail("无法连接 BrowserBot 本机服务：" + err.Error()), ""
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	got := resp.Header.Get("Mcp-Session-Id")
	if resp.StatusCode == http.StatusAccepted {
		return nil, got
	}
	if resp.StatusCode != http.StatusOK {
		return fail(fmt.Sprintf("BrowserBot 本机服务返回 %d：%s", resp.StatusCode, strings.TrimSpace(string(body)))), got
	}
	return bytes.TrimSpace(body), got
}
