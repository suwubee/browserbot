package main

// 服务本体：HTTP API（/api/<方法>）、MCP（/mcp）、插件连接（/ext，WebSocket），以及按需打开浏览器。

import (
	"bytes"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type rpcResult struct {
	result json.RawMessage
	err    error
}

type pendingCall struct {
	ch   chan rpcResult
	conn *wsConn
}

type service struct {
	port    int
	token   string
	cdpAddr string

	mu         sync.Mutex
	ext        *wsConn
	extInfo    map[string]any
	pending    map[int64]pendingCall
	events     []json.RawMessage
	waiters    []chan struct{}
	lastLaunch time.Time

	seq      int64
	cdp      *cdpClient
	input    *inputCtl
	sessions *mcpSessions
}

var errNoExtension = errors.New("浏览器扩展未连接：请确认 Chrome 已打开，并在 BrowserBot「设置 → 本机桥接」中启用")

func newService(port int, token, cdpAddr string) *service {
	s := &service{port: port, token: token, cdpAddr: cdpAddr, pending: map[int64]pendingCall{}}
	s.cdp = newCDP(s)
	s.input = newInputCtl()
	s.sessions = newMcpSessions()
	return s
}

func (s *service) mcpURL() string { return fmt.Sprintf("http://127.0.0.1:%d/mcp", s.port) }

func runServe(c cli) {
	port := resolvePort(c)
	token, tokenFrom := resolveToken(c)
	if c.has("detach") {
		if ok, _ := probe(port, token); ok {
			fmt.Printf("BrowserBot 本机服务已在运行：http://127.0.0.1:%d\n", port)
			return
		}
		var args []string
		for _, a := range os.Args[1:] {
			if a != "--detach" {
				args = append(args, a)
			}
		}
		if err := startDetached(selfExe(), args, dataPath("bridge.log")); err != nil {
			logf("后台启动失败：%v", err)
			os.Exit(1)
		}
		return
	}
	cleanupOldExe()
	s := newService(port, token, c.str("cdp", envOr("BROWSERBOT_CDP", "9222")))
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		if isAddrInUse(err) {
			logf("端口 %d 已被占用（可能已有 BrowserBot 服务在运行）", port)
			os.Exit(0)
		}
		logf("启动失败：%v", err)
		os.Exit(1)
	}
	// 只有用 token 文件的服务（本机消息、登录启动、mcp 子命令启动的）写 pid 文件：token 变了时它们可被替换；
	// 手动用 --token 运行的服务不会被结束
	if tokenFrom == dataPath("token") {
		writePid()
	}
	logf("v%s 已监听 http://127.0.0.1:%d（MCP：%s，插件连接：ws://127.0.0.1:%d/ext）", version, port, s.mcpURL(), port)
	logf("token 来自 %s（插件「设置 → 本机桥接」会自动获取；Python 客户端读取 ~/.browserbot/token）", tokenFrom)
	go func() {
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
		<-sig
		removePid()
		os.Exit(0)
	}()
	srv := &http.Server{Handler: s, ReadHeaderTimeout: 10 * time.Second}
	err = srv.Serve(ln)
	removePid()
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		logf("服务退出：%v", err)
		os.Exit(1)
	}
}

func envOr(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

func envDuration(name string, def time.Duration) time.Duration {
	if v, err := strconv.ParseFloat(os.Getenv(name), 64); err == nil && v > 0 {
		return time.Duration(v * float64(time.Second))
	}
	return def
}

func isAddrInUse(err error) bool {
	if errors.Is(err, syscall.EADDRINUSE) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "address already in use") || strings.Contains(msg, "only one usage of each socket address")
}

// ---------- HTTP ----------
func writeJSON(w http.ResponseWriter, code int, v any) {
	b, _ := json.Marshal(v)
	writeRaw(w, code, b)
}

func writeRaw(w http.ResponseWriter, code int, b []byte) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_, _ = w.Write(b)
}

func (s *service) authed(r *http.Request) bool {
	t := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(t) > 7 && strings.EqualFold(t[:7], "bearer ") {
		t = strings.TrimSpace(t[7:])
	} else if x := r.Header.Get("X-Browserbot-Token"); x != "" {
		t = x
	} else {
		t = r.URL.Query().Get("token")
	}
	return t != "" && subtle.ConstantTimeCompare([]byte(t), []byte(s.token)) == 1
}

var methodRe = regexp.MustCompile(`^[\w.]+$`)

// 只接受用本机地址访问的请求：防止 DNS 重绑定（网页把自己的域名解析到 127.0.0.1 后同源读取 /ping）
func localHost(h string) bool {
	if host, _, err := net.SplitHostPort(h); err == nil {
		h = host
	}
	h = strings.Trim(h, "[]")
	return h == "127.0.0.1" || h == "::1" || strings.EqualFold(h, "localhost")
}

func (s *service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !localHost(r.Host) {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "forbidden host"})
		return
	}
	if r.URL.Path == "/ext" {
		s.handleExt(w, r)
		return
	}
	// 网页发起的跨站请求一律拒绝（浏览器总会带上 Origin；插件页面的 Origin 是 chrome-extension://）
	if o := r.Header.Get("Origin"); o != "" && !strings.HasPrefix(o, "chrome-extension://") {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "forbidden origin"})
		return
	}
	if r.URL.Path == "/ping" {
		writeJSON(w, http.StatusOK, map[string]any{"app": "browserbot-bridge", "version": version, "pid": os.Getpid(), "path": selfExe()})
		return
	}
	if !s.authed(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "token 无效（见 ~/.browserbot/token）"})
		return
	}
	switch {
	case r.URL.Path == "/mcp":
		s.handleMcpHTTP(w, r)
	case r.Method == http.MethodGet && r.URL.Path == "/status":
		st := s.status()
		if r.URL.Query().Has("input") { // 检测服务是否活着也用这个地址，默认不碰输入驱动
			st["input"] = s.input.status()
		}
		writeJSON(w, http.StatusOK, st)
	case r.Method == http.MethodGet && r.URL.Path == "/events":
		n, _ := strconv.Atoi(r.URL.Query().Get("n"))
		if n <= 0 {
			n = 100
		}
		s.mu.Lock()
		ev := s.events
		if len(ev) > n {
			ev = ev[len(ev)-n:]
		}
		ev = append([]json.RawMessage{}, ev...)
		s.mu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"events": ev})
	case r.Method == http.MethodPost && r.URL.Path == "/shutdown":
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		go func() {
			time.Sleep(150 * time.Millisecond)
			removePid()
			os.Exit(0)
		}()
	case r.Method == http.MethodPost && r.URL.Path == "/shortcut": // 本机消息主机转来的：生成桌面图标
		var p struct {
			PID  int          `json:"pid"`
			Text shortcutText `json:"text"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&p); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		file, err := shortcutForPID(p.PID, p.Text)
		if err != nil {
			logf("生成图标：%v", err)
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"file": file})
	case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/api/"):
		s.handleAPI(w, r, strings.TrimPrefix(r.URL.Path, "/api/"))
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
	}
}

func (s *service) handleAPI(w http.ResponseWriter, r *http.Request, method string) {
	if !methodRe.MatchString(method) {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found"})
		return
	}
	if !strings.Contains(r.Header.Get("Content-Type"), "application/json") {
		writeJSON(w, http.StatusUnsupportedMediaType, map[string]any{"error": "需要 content-type: application/json"})
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 20<<20))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	params := json.RawMessage(bytes.TrimSpace(body))
	if len(params) == 0 {
		params = json.RawMessage("{}")
	}
	if !json.Valid(params) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体不是合法的 JSON"})
		return
	}
	// 脚本用请求头 X-BrowserBot-Agent 声明自己是谁（多个程序同时操作时，插件据此给标签页打「谁在操作」的标签）。
	// 请求头只能是 ASCII：中文名字按百分号编码传
	if name := strings.TrimSpace(r.Header.Get("X-BrowserBot-Agent")); name != "" {
		if dec, err := url.PathUnescape(name); err == nil {
			name = dec
		}
		var m map[string]json.RawMessage
		if json.Unmarshal(params, &m) == nil && m != nil {
			if _, has := m["agent"]; !has {
				m["agent"], _ = json.Marshal(name)
				params, _ = json.Marshal(m)
			}
		}
	}
	res, err := s.call(method, params, 10*time.Minute)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	if len(res) == 0 {
		res = json.RawMessage("null")
	}
	writeRaw(w, http.StatusOK, append(append([]byte(`{"result":`), res...), '}'))
}

func (s *service) status() map[string]any {
	s.mu.Lock()
	info, connected, pending := s.extInfo, s.ext != nil, len(s.pending)
	s.mu.Unlock()
	return map[string]any{
		"connected": connected, "extension": info, "pending": pending, "remoteCdp": s.cdp.status(),
		"version": version, "pid": os.Getpid(), "mcp": s.mcpURL(), "path": selfExe(), "mcpSessions": s.sessions.count(),
	}
}

func (s *service) serverInfo() map[string]any {
	return map[string]any{"path": selfExe(), "port": s.port, "version": version, "mcp": s.mcpURL(), "pid": os.Getpid(), "runtime": "go"}
}

// ---------- 插件连接（WebSocket） ----------
func (s *service) handleExt(w http.ResponseWriter, r *http.Request) {
	if !strings.HasPrefix(r.Header.Get("Origin"), "chrome-extension://") {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	conn, err := wsAccept(w, r)
	if err != nil {
		return
	}
	if t := r.URL.Query().Get("token"); t == "" || subtle.ConstantTimeCompare([]byte(t), []byte(s.token)) != 1 {
		logf("插件 token 不正确，已拒绝")
		conn.close(4401)
		return
	}
	s.mu.Lock()
	old := s.ext
	s.ext, s.extInfo = conn, nil
	s.mu.Unlock()
	if old != nil {
		old.close(4000)
	}
	go s.readExt(conn)
}

func (s *service) readExt(conn *wsConn) {
	for {
		msg, err := conn.read()
		if err != nil {
			break
		}
		s.onExtMessage(conn, msg)
	}
	conn.close(1000)
	s.mu.Lock()
	current := s.ext == conn
	if current {
		s.ext, s.extInfo = nil, nil
	}
	var failed []chan rpcResult
	for id, p := range s.pending {
		if p.conn == conn {
			failed = append(failed, p.ch)
			delete(s.pending, id)
		}
	}
	s.mu.Unlock()
	for _, ch := range failed {
		ch <- rpcResult{err: errors.New("插件连接已断开")}
	}
	if current {
		logf("插件已断开")
		s.cdp.detachAll()
		s.input.release()
	}
}

func (s *service) onExtMessage(conn *wsConn, raw []byte) {
	var m struct {
		Type        string          `json:"type"`
		ID          int64           `json:"id"`
		Method      string          `json:"method"`
		Params      json.RawMessage `json:"params"`
		Result      json.RawMessage `json:"result"`
		Error       string          `json:"error"`
		Event       json.RawMessage `json:"event"`
		Name        string          `json:"name"`
		Version     string          `json:"version"`
		ExtensionID string          `json:"extensionId"`
		Docs        json.RawMessage `json:"docs"`
	}
	if json.Unmarshal(raw, &m) != nil {
		return
	}
	switch m.Type {
	case "hello":
		info := map[string]any{"type": "hello", "name": m.Name, "version": m.Version}
		if m.ExtensionID != "" {
			info["extensionId"] = m.ExtensionID
		}
		s.mu.Lock()
		if s.ext == conn {
			s.extInfo = info
		}
		waiters := s.waiters
		s.waiters = nil
		s.mu.Unlock()
		logf("插件已连接：%s v%s", m.Name, m.Version)
		// 告诉插件本服务的信息（版本、MCP 地址、程序位置），开发者 API 页据此显示接入方式
		_ = conn.sendJSON(map[string]any{"type": "welcome", "server": s.serverInfo()})
		if len(m.Docs) > 0 && string(m.Docs) != "null" {
			saveDocs(m.Docs)
		}
		if cfg := loadConfig(); cfg.addExtension(m.ExtensionID) {
			_ = saveConfig(cfg)
		}
		for _, w := range waiters {
			close(w)
		}
	case "req":
		go s.handleExtReq(conn, m.ID, m.Method, m.Params)
	case "event":
		s.mu.Lock()
		s.events = append(s.events, m.Event)
		if len(s.events) > 500 {
			s.events = s.events[len(s.events)-500:]
		}
		s.mu.Unlock()
	case "result":
		s.mu.Lock()
		p, ok := s.pending[m.ID]
		delete(s.pending, m.ID)
		s.mu.Unlock()
		if !ok {
			return
		}
		if m.Error != "" {
			p.ch <- rpcResult{err: errors.New(m.Error)}
		} else {
			p.ch <- rpcResult{result: m.Result}
		}
	}
}

func (s *service) extConn() *wsConn {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ext
}

// 调用插件 API。插件没连上时：先等它重连（约 3 秒一次），仍没有就打开浏览器并唤起插件，再等它连上
func (s *service) call(method string, params any, timeout time.Duration) (json.RawMessage, error) {
	conn := s.extConn()
	if conn == nil {
		conn = s.waitExtension(envDuration("BROWSERBOT_RECONNECT_WAIT", 4*time.Second))
	}
	if conn == nil && s.launchBrowser() {
		conn = s.waitExtension(envDuration("BROWSERBOT_LAUNCH_WAIT", 60*time.Second))
	}
	if conn == nil {
		return nil, errNoExtension
	}
	id := atomic.AddInt64(&s.seq, 1)
	ch := make(chan rpcResult, 1)
	s.mu.Lock()
	s.pending[id] = pendingCall{ch: ch, conn: conn}
	s.mu.Unlock()
	if err := conn.sendJSON(map[string]any{"type": "call", "id": id, "method": method, "params": params}); err != nil {
		s.mu.Lock()
		delete(s.pending, id)
		s.mu.Unlock()
		return nil, err
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case r := <-ch:
		return r.result, r.err
	case <-timer.C:
		s.mu.Lock()
		delete(s.pending, id)
		s.mu.Unlock()
		return nil, fmt.Errorf("调用 %s 超时", method)
	}
}

func (s *service) waitExtension(d time.Duration) *wsConn {
	ch := make(chan struct{})
	s.mu.Lock()
	if s.ext != nil {
		c := s.ext
		s.mu.Unlock()
		return c
	}
	s.waiters = append(s.waiters, ch)
	s.mu.Unlock()
	select {
	case <-ch:
	case <-time.After(d):
	}
	return s.extConn()
}

// 推送给插件（远程 CDP 事件等）
func (s *service) sendExt(v any) {
	if c := s.extConn(); c != nil {
		_ = c.sendJSON(v)
	}
}

// ---------- 进程文件 ----------
func writePid() {
	_ = writeFileAtomic(dataPath("bridge.pid"), []byte(strconv.Itoa(os.Getpid())), 0o600)
}

func removePid() {
	if b, err := os.ReadFile(dataPath("bridge.pid")); err == nil && strings.TrimSpace(string(b)) == strconv.Itoa(os.Getpid()) {
		_ = os.Remove(dataPath("bridge.pid"))
	}
}
