// BrowserBot 本机服务（bridge）：插件通过它对外提供 HTTP API 与 MCP。单个可执行文件，不依赖 Node / Python。
//
//	browserbot-bridge serve               运行服务（默认子命令）：http://127.0.0.1:17310，MCP 地址 /mcp
//	browserbot-bridge mcp                 stdio 方式的 MCP（给只能用命令启动的客户端）：转发到本机服务，服务没运行时先在后台启动
//	browserbot-bridge install <插件ID>    一次性安装：复制到 ~/.browserbot/bin，注册 Chrome 本机消息主机（之后插件勾选
//	                                      「本机桥接」即可启动服务），并设为登录后自动运行
//	browserbot-bridge uninstall           撤销安装（保留 token 与配置）
//	browserbot-bridge status              查看服务状态
//
// Chrome 以本机消息主机方式启动它时（第一个参数为 chrome-extension://<ID>/），会确保服务在运行，并把地址与 token 告诉插件。
// 有任务而浏览器没连上时，服务会打开 Chrome 并唤起插件，再执行任务。
//
// 安全：只监听 127.0.0.1；除 /ping 外所有请求都要 token；拒绝带网页 Origin 的请求（防止网站跨站驱动浏览器）。
package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
)

var version = "dev" // 构建时用 -ldflags "-X main.version=…" 写入

const (
	defaultPort = 17310
	hostName    = "com.browserbot.bridge"
)

const usage = `用法：browserbot-bridge [serve|mcp|install <插件ID>|uninstall|status|version] [选项]
  --port 17310      服务端口（默认取 ~/.browserbot/config.json，否则 17310）
  --token <令牌>    访问令牌（默认 ~/.browserbot/token，没有时自动生成）
  --cdp 9222        远程 CDP 驱动连接的 Chrome 调试端口
  --detach          serve：在后台运行后立即返回
  install 选项：--profile-dir <Chrome 用户数据目录>（可多次）  --no-autostart  --no-start`

func main() {
	args := os.Args[1:]
	if len(args) > 0 && strings.HasPrefix(args[0], "chrome-extension://") {
		runNative(args[0])
		return
	}
	c := parseArgs(args)
	cmd := "serve"
	if len(c.pos) > 0 {
		cmd, c.pos = c.pos[0], c.pos[1:]
	}
	if c.has("mcp") { // 兼容旧写法 --mcp
		cmd = "mcp"
	}
	switch cmd {
	case "serve":
		runServe(c)
	case "mcp":
		runMcpStdio(c)
	case "install":
		os.Exit(runInstall(c))
	case "uninstall":
		os.Exit(runUninstall())
	case "relaunch": // 内部使用：一键重启浏览器时另起的进程
		os.Exit(runRelaunch(c))
	case "silent": // 内部使用：双击桌面图标时运行
		os.Exit(runSilent(c))
	case "status":
		os.Exit(runStatus(c))
	case "version":
		fmt.Println(version)
	default:
		fmt.Fprintln(os.Stderr, usage)
		os.Exit(2)
	}
}

// ---------- 命令行参数：子命令与位置参数可以和 --选项 混排 ----------
type cli struct {
	pos   []string
	flags map[string][]string
}

var boolFlags = map[string]bool{"mcp": true, "detach": true, "no-autostart": true, "no-start": true, "yes": true, "help": true}

func parseArgs(args []string) cli {
	c := cli{flags: map[string][]string{}}
	for i := 0; i < len(args); i++ {
		a := args[i]
		if !strings.HasPrefix(a, "--") || a == "--" {
			c.pos = append(c.pos, a)
			continue
		}
		name := strings.TrimPrefix(a, "--")
		if k, v, ok := strings.Cut(name, "="); ok {
			c.flags[k] = append(c.flags[k], v)
			continue
		}
		if boolFlags[name] || i+1 >= len(args) || strings.HasPrefix(args[i+1], "--") {
			c.flags[name] = append(c.flags[name], "")
			continue
		}
		c.flags[name] = append(c.flags[name], args[i+1])
		i++
	}
	return c
}

func (c cli) has(name string) bool { _, ok := c.flags[name]; return ok }

func (c cli) str(name, def string) string {
	if v := c.flags[name]; len(v) > 0 && v[len(v)-1] != "" {
		return v[len(v)-1]
	}
	return def
}

func (c cli) all(name string) []string {
	var out []string
	for _, v := range c.flags[name] {
		if v != "" {
			out = append(out, v)
		}
	}
	return out
}

// ---------- 数据目录：~/.browserbot（可用 BROWSERBOT_HOME 改） ----------
func dataDir() string {
	if d := os.Getenv("BROWSERBOT_HOME"); d != "" {
		return d
	}
	home, err := os.UserHomeDir()
	if err != nil {
		home = "."
	}
	return filepath.Join(home, ".browserbot")
}

func dataPath(name ...string) string { return filepath.Join(append([]string{dataDir()}, name...)...) }

func exeName() string {
	if runtime.GOOS == "windows" {
		return "browserbot-bridge.exe"
	}
	return "browserbot-bridge"
}

func installedExe() string { return dataPath("bin", exeName()) }

func selfExe() string {
	p, err := os.Executable()
	if err != nil {
		return os.Args[0]
	}
	if r, err := filepath.EvalSymlinks(p); err == nil {
		return r
	}
	return p
}

func logf(format string, a ...any) { fmt.Fprintf(os.Stderr, "[bridge] "+format+"\n", a...) }

func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// ---------- 配置：端口、插件 ID（自动打开浏览器用）、Chrome 启动方式 ----------
type chromeCfg struct {
	Path string   `json:"path,omitempty"`
	Args []string `json:"args,omitempty"`
}

type config struct {
	Port         int        `json:"port,omitempty"`
	ExtensionIDs []string   `json:"extensionIds,omitempty"`
	Chrome       *chromeCfg `json:"chrome,omitempty"`
	AutoLaunch   *bool      `json:"autoLaunch,omitempty"` // false：有任务时不自动打开浏览器
}

func loadConfig() config {
	var c config
	if b, err := os.ReadFile(dataPath("config.json")); err == nil {
		_ = json.Unmarshal(b, &c)
	}
	return c
}

func saveConfig(c config) error {
	b, _ := json.MarshalIndent(c, "", "  ")
	return writeFileAtomic(dataPath("config.json"), b, 0o600)
}

// 记住插件 ID（最近的排在最前），返回是否有变化
func (c *config) addExtension(id string) bool {
	if !validExtID(id) {
		return false
	}
	if len(c.ExtensionIDs) > 0 && c.ExtensionIDs[0] == id {
		return false
	}
	list := []string{id}
	for _, x := range c.ExtensionIDs {
		if x != id && len(list) < 5 {
			list = append(list, x)
		}
	}
	c.ExtensionIDs = list
	return true
}

func validExtID(id string) bool {
	if len(id) != 32 {
		return false
	}
	for _, r := range id {
		if r < 'a' || r > 'p' {
			return false
		}
	}
	return true
}

func resolvePort(c cli) int {
	for _, v := range []string{c.str("port", ""), os.Getenv("BROWSERBOT_PORT")} {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	if p := loadConfig().Port; p > 0 {
		return p
	}
	return defaultPort
}

// token：--token > BROWSERBOT_TOKEN > ~/.browserbot/token（没有就生成）
func resolveToken(c cli) (string, string) {
	if v := c.str("token", ""); v != "" {
		return v, "--token"
	}
	if v := os.Getenv("BROWSERBOT_TOKEN"); v != "" {
		return v, "BROWSERBOT_TOKEN"
	}
	return loadOrCreateToken(), dataPath("token")
}

func loadOrCreateToken() string {
	if b, err := os.ReadFile(dataPath("token")); err == nil {
		if t := strings.TrimSpace(string(b)); t != "" {
			return t
		}
	}
	buf := make([]byte, 16)
	_, _ = rand.Read(buf)
	t := hex.EncodeToString(buf)
	_ = os.MkdirAll(dataDir(), 0o700)
	_ = os.WriteFile(dataPath("token"), []byte(t+"\n"), 0o600)
	return t
}
