package main

// Chrome 本机消息主机（native messaging）：插件勾选「本机桥接」时由 Chrome 启动本程序，参数为 chrome-extension://<ID>/。
// 消息格式：4 字节长度（本机字节序，小端）+ UTF-8 JSON。本程序确保后台服务在运行，再把地址、token、版本告诉插件，
// 并记下插件 ID 与 Chrome 的启动方式（之后有任务而浏览器没开时，服务据此打开浏览器）。

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"time"
)

func readNative(r io.Reader) ([]byte, error) {
	var n uint32
	if err := binary.Read(r, binary.LittleEndian, &n); err != nil {
		return nil, err
	}
	if n > 64<<20 {
		return nil, errors.New("native message too large")
	}
	buf := make([]byte, n)
	_, err := io.ReadFull(r, buf)
	return buf, err
}

func writeNative(w io.Writer, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	var h [4]byte
	binary.LittleEndian.PutUint32(h[:], uint32(len(b)))
	if _, err := w.Write(append(h[:], b...)); err != nil {
		return err
	}
	return nil
}

func runNative(origin string) {
	// stdout 只能写本机消息；日志写到文件
	if f, err := os.OpenFile(dataPath("bridge.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
		os.Stderr = f
	}
	extID := strings.TrimSuffix(strings.TrimPrefix(origin, "chrome-extension://"), "/")
	msgs := make(chan []byte, 4)
	go func() {
		in := bufio.NewReader(os.Stdin)
		for {
			m, err := readNative(in)
			if err != nil {
				close(msgs)
				return
			}
			msgs <- m
		}
	}()
	var hello struct {
		Type string          `json:"type"`
		Port int             `json:"port"`
		Docs json.RawMessage `json:"docs"`
		Text shortcutText    `json:"text"`
	}
	select {
	case m, ok := <-msgs:
		if ok {
			_ = json.Unmarshal(m, &hello)
		}
	case <-time.After(5 * time.Second):
	}

	browser := findHostBrowser()
	// 插件只问是哪个浏览器，或要求重启它、生成桌面图标：不走连接流程
	if hello.Type == "browser" || hello.Type == "restart" || hello.Type == "shortcut" {
		reply := map[string]any{"type": hello.Type, "ok": browser != nil, "version": version}
		if browser != nil {
			reply["browser"] = browser.info()
		}
		if hello.Type == "restart" {
			if err := scheduleRestart(browser); err != nil {
				reply["ok"], reply["error"] = false, err.Error()
				logf("重启浏览器：%v", err)
			}
		}
		if hello.Type == "shortcut" {
			file, err := requestShortcut(browser, hello.Text)
			if reply["file"] = file; err != nil {
				reply["ok"], reply["error"] = false, err.Error()
				logf("生成图标：%v", err)
			}
		}
		_ = writeNative(os.Stdout, reply)
		return
	}

	cfg := loadConfig()
	changed := cfg.addExtension(extID)
	if hello.Port > 0 && hello.Port != cfg.Port {
		cfg.Port, changed = hello.Port, true
	}
	if ch := browser.launchCfg(); ch != nil && !reflect.DeepEqual(ch, cfg.Chrome) {
		cfg.Chrome, changed = ch, true
	}
	if changed {
		_ = saveConfig(cfg)
	}
	if len(hello.Docs) > 0 {
		saveDocs(hello.Docs)
	}
	port := cfg.Port
	if port == 0 {
		port = defaultPort
	}
	token := loadOrCreateToken()
	status, err := ensureService(port, token)
	reply := map[string]any{"type": "info", "ok": err == nil, "status": status, "token": token, "port": port,
		"version": version, "path": selfExe(), "mcp": fmt.Sprintf("http://127.0.0.1:%d/mcp", port)}
	if browser != nil {
		reply["browser"] = browser.info()
	}
	if err != nil {
		reply["error"] = err.Error()
		var busy *portBusyError
		if errors.As(err, &busy) {
			reply["busy"] = busy.info()
		}
		logf("本机消息：服务启动失败：%v", err)
	}
	_ = writeNative(os.Stdout, reply)
	// 等插件收到后断开（stdin 关闭），最多 10 秒
	deadline := time.After(10 * time.Second)
	for {
		select {
		case _, ok := <-msgs:
			if !ok {
				return
			}
		case <-deadline:
			return
		}
	}
}

// ---------- 服务进程管理 ----------

// 探测端口上的服务：ok=token 正确且在运行；bridge=那里确实是 BrowserBot 服务（token 可能不同）
func probe(port int, token string) (ok bool, bridge bool) {
	client := &http.Client{Timeout: 1500 * time.Millisecond}
	req, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/status", port), nil)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := client.Do(req)
	if err != nil {
		return false, false
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	return resp.StatusCode == http.StatusOK, resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusUnauthorized
}

// 后台启动服务。优先用安装好的程序：安装命令是从「下载」目录运行的，服务不能一直占着那份文件（Windows 会锁住它，
// 再运行一次安装命令就覆盖不了）
func startService(port int) error {
	if startWithLaunchd(port) {
		return nil
	}
	exe := installedExe()
	if _, err := os.Stat(exe); err != nil {
		exe = selfExe()
	}
	return startDetached(exe, []string{"serve", "--port", strconv.Itoa(port)}, dataPath("bridge.log"))
}

// macOS：优先交给 launchd 启动（就是登录后自动运行的那个任务）。这样服务只代表它自己，
// 辅助功能授权不会因为是从终端还是 Chrome 启动的，算到别的程序头上
func startWithLaunchd(port int) bool {
	if runtime.GOOS != "darwin" || os.Getenv("BROWSERBOT_HOME") != "" {
		return false
	}
	want := loadConfig().Port
	if want == 0 {
		want = defaultPort
	}
	if port != want { // 任务按配置的端口运行
		return false
	}
	if _, err := os.Stat(launchAgentPath()); err != nil {
		return false
	}
	return exec.Command("launchctl", "kickstart", serviceJob().target()).Run() == nil
}

func waitAlive(port int, token string, d time.Duration) bool {
	end := time.Now().Add(d)
	for time.Now().Before(end) {
		if ok, _ := probe(port, token); ok {
			return true
		}
		time.Sleep(150 * time.Millisecond)
	}
	return false
}

// 确保服务在运行：返回 running（已在运行）或 started（刚启动）
func ensureService(port int, token string) (string, error) {
	ok, bridge := probe(port, token)
	if ok {
		return "running", nil
	}
	if bridge {
		// 端口上是 token 不同的旧服务（例如 token 文件被换过）：是本程序记下的就结束它，用当前 token 重启
		stopStaleService(port)
	}
	// 端口还被占着（别的 BrowserBot 服务或其它程序）：新服务也绑不上，直接说明是谁，不必干等
	if busy := portHolder(port); busy != nil {
		return "", busy
	}
	if err := startService(port); err != nil {
		return "", err
	}
	if waitAlive(port, token, 8*time.Second) {
		return "started", nil
	}
	if busy := portHolder(port); busy != nil {
		return "", busy
	}
	return "", fmt.Errorf("服务没有在 %d 端口启动，详见 %s", port, dataPath("bridge.log"))
}

// /ping 不需要 token：返回端口上 BrowserBot 服务的版本、进程号和程序位置；不是 BrowserBot 时为 nil
type pingInfo struct {
	App     string `json:"app"`
	Version string `json:"version"`
	PID     int    `json:"pid"`
	Path    string `json:"path"`
}

func pingPort(port int) *pingInfo {
	client := &http.Client{Timeout: 1500 * time.Millisecond}
	resp, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/ping", port))
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	var p pingInfo
	if json.NewDecoder(resp.Body).Decode(&p) != nil || p.App != "browserbot-bridge" {
		return nil
	}
	return &p
}

// 端口被占用：App 为 true 时是另一个 BrowserBot 服务（token 不同，例如用别的 BROWSERBOT_HOME 或 --token 运行的）。
// 不替用户结束它（可能是有意运行的），只说明是哪个进程、怎么结束
type portBusyError struct {
	Port int
	App  *pingInfo
}

func (e *portBusyError) Error() string {
	if e.App == nil {
		return fmt.Sprintf("端口 %d 被其它程序占用：请换一个端口", e.Port)
	}
	who := fmt.Sprintf("v%s，进程 %d", e.App.Version, e.App.PID)
	if e.App.Path != "" { // 0.1.6 及更早的服务 /ping 不报程序位置
		who += "，" + e.App.Path
	}
	return fmt.Sprintf("端口 %d 被另一个 BrowserBot 本机服务占用（%s），它用的 token 与 %s 不同；结束它：%s",
		e.Port, who, dataPath("token"), killCmd(e.App.PID))
}

// 告诉插件的详细信息（插件按界面语言显示）
func (e *portBusyError) info() map[string]any {
	if e.App == nil {
		return map[string]any{"app": false}
	}
	return map[string]any{"app": true, "pid": e.App.PID, "version": e.App.Version, "path": e.App.Path, "kill": killCmd(e.App.PID)}
}

func killCmd(pid int) string {
	if runtime.GOOS == "windows" {
		return fmt.Sprintf("taskkill /PID %d /F", pid)
	}
	return fmt.Sprintf("kill %d", pid)
}

func portOpen(port int) bool {
	c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 800*time.Millisecond)
	if err != nil {
		return false
	}
	c.Close()
	return true
}

// 端口上有程序在监听时返回是谁；空闲时返回 nil
func portHolder(port int) *portBusyError {
	if !portOpen(port) {
		return nil
	}
	return &portBusyError{Port: port, App: pingPort(port)}
}

// 只结束本程序自己报告的进程（/ping 返回的 pid 与 pid 文件一致），避免误杀
func stopStaleService(port int) {
	p := pingPort(port)
	if p == nil || p.PID <= 0 {
		return
	}
	b, err := os.ReadFile(dataPath("bridge.pid"))
	if err != nil || strings.TrimSpace(string(b)) != strconv.Itoa(p.PID) {
		return
	}
	if proc, err := os.FindProcess(p.PID); err == nil {
		_ = proc.Kill()
		for end := time.Now().Add(2 * time.Second); portOpen(port) && time.Now().Before(end); {
			time.Sleep(100 * time.Millisecond)
		}
	}
}

// 让正在运行的服务退出（安装新版本、卸载时）
func shutdownService(port int, token string) {
	client := &http.Client{Timeout: 2 * time.Second}
	req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/shutdown", port), nil)
	req.Header.Set("Authorization", "Bearer "+token)
	if resp, err := client.Do(req); err == nil {
		resp.Body.Close()
		for i := 0; i < 20; i++ {
			if _, bridge := probe(port, token); !bridge {
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
	}
	stopStaleService(port)
}

func runStatus(c cli) int {
	port := resolvePort(c)
	token, _ := resolveToken(c)
	client := &http.Client{Timeout: 2 * time.Second}
	req, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/status?input=1", port), nil)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := client.Do(req)
	if err != nil {
		fmt.Printf("BrowserBot 本机服务未运行（端口 %d）\n", port)
		return 1
	}
	defer resp.Body.Close()
	var st map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&st)
	b, _ := json.MarshalIndent(st, "", "  ")
	fmt.Printf("BrowserBot 本机服务：http://127.0.0.1:%d（HTTP %d）\n%s\n", port, resp.StatusCode, b)
	if resp.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}
