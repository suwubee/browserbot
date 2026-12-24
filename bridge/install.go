package main

// 一次性安装：
//  1. 把本程序复制到 ~/.browserbot/bin（Windows：%USERPROFILE%\.browserbot\bin）
//  2. 注册 Chrome 本机消息主机 com.browserbot.bridge（Chrome / Edge / Chromium / Brave；macOS、Linux 写清单文件，
//     Windows 写注册表）。之后插件勾选「本机桥接」，Chrome 就能启动本程序，由它在后台运行服务
//  3. 登录后自动运行服务（macOS LaunchAgent、Windows 启动项、Linux 自启动项），浏览器没开时也能接任务并打开浏览器
//  4. 立即在后台启动服务
// Chrome 只允许启动登记过的本机程序，所以这一步无法由插件代劳；之后不再需要命令行。

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

var winBrowserKeys = []string{
	`Software\Google\Chrome\NativeMessagingHosts`,
	`Software\Microsoft\Edge\NativeMessagingHosts`,
	`Software\Chromium\NativeMessagingHosts`,
	`Software\BraveSoftware\Brave-Browser\NativeMessagingHosts`,
}

const winRunKey = `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`

func runInstall(c cli) int {
	var ids []string
	for _, id := range c.pos {
		if !validExtID(id) {
			fmt.Fprintf(os.Stderr, "插件 ID 不正确：%s（应为 32 个 a-p 字母；请从插件的开发者 API 页复制完整的安装命令）\n", id)
			return 2
		}
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		fmt.Fprintln(os.Stderr, "需要插件 ID：请从插件「设置 → 本机桥接」或开发者 API 页复制完整的安装命令")
		return 2
	}
	target := installedExe()
	if err := copySelf(target); err != nil {
		fmt.Fprintf(os.Stderr, "复制程序失败：%v\n", err)
		return 1
	}
	cfg := loadConfig()
	for i := len(ids) - 1; i >= 0; i-- {
		cfg.addExtension(ids[i])
	}
	if p, err := strconv.Atoi(c.str("port", "")); err == nil && p > 0 {
		cfg.Port = p
	}
	if err := saveConfig(cfg); err != nil {
		fmt.Fprintf(os.Stderr, "写配置失败：%v\n", err)
		return 1
	}
	token := loadOrCreateToken()
	port := cfg.Port
	if port == 0 {
		port = defaultPort
	}

	// 本机消息主机清单：允许的来源合并已有的（同一台电脑上的多个 Chrome 配置 / 多个插件 ID）
	manifestPath := dataPath("native", hostName+".json")
	origins := map[string]bool{}
	var list []string
	addOrigin := func(o string) {
		if !origins[o] {
			origins[o] = true
			list = append(list, o)
		}
	}
	for _, id := range ids {
		addOrigin("chrome-extension://" + id + "/")
	}
	if b, err := os.ReadFile(manifestPath); err == nil {
		var old struct {
			AllowedOrigins []string `json:"allowed_origins"`
		}
		if json.Unmarshal(b, &old) == nil {
			for _, o := range old.AllowedOrigins {
				addOrigin(o)
			}
		}
	}
	manifest, _ := json.MarshalIndent(map[string]any{
		"name": hostName, "description": "BrowserBot local service", "path": target, "type": "stdio", "allowed_origins": list,
	}, "", "  ")
	if err := writeFileAtomic(manifestPath, manifest, 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "写本机消息主机清单失败：%v\n", err)
		return 1
	}
	var registered []string
	if runtime.GOOS == "windows" {
		for _, key := range winBrowserKeys {
			k := `HKCU\` + key + `\` + hostName
			if err := exec.Command("reg", "add", k, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f").Run(); err == nil {
				registered = append(registered, k)
			}
		}
	} else {
		for _, dir := range hostDirs(c.all("profile-dir")) {
			if err := writeFileAtomic(filepath.Join(dir, hostName+".json"), manifest, 0o644); err == nil {
				registered = append(registered, dir)
			}
		}
	}
	if len(registered) == 0 {
		fmt.Fprintln(os.Stderr, "没能注册到任何浏览器（找不到 Chrome 的配置目录）")
		return 1
	}

	// 已有旧版本服务在运行：让它退出，用新程序重新启动。要在设置自动运行之前：macOS 登记后立即启动新服务，
	// 端口还被占着它就直接退出，launchd 要隔 10 秒才肯再启动它
	if ok, _ := probe(port, token); ok {
		shutdownService(port, token)
	}
	autostart := "否"
	if !c.has("no-autostart") {
		if err := installAutostart(target); err != nil {
			fmt.Fprintf(os.Stderr, "设置登录后自动运行失败：%v\n", err)
		} else {
			autostart = "是"
		}
	}
	service := "未启动（--no-start）"
	if c.has("no-start") {
		if runtime.GOOS == "darwin" && autostart == "是" && waitAlive(port, token, 8*time.Second) { // 登记时已经启动了
			shutdownService(port, token)
		}
	} else if st, err := startInstalled(port, token, autostart == "是"); err != nil {
		service = "启动失败：" + err.Error()
	} else {
		service = fmt.Sprintf("运行中（%s）", st)
	}
	fmt.Printf(`已安装 BrowserBot 本机服务 v%s
  程序：%s
  已注册的浏览器：%d 处
  登录后自动运行：%s
  服务：%s
  MCP 地址：http://127.0.0.1:%d/mcp（token 在 %s）
下一步：回到插件「设置 → 本机桥接」勾选启用（已勾选的会自动连上），然后复制接入命令到编程工具。
`, version, target, len(registered), autostart, service, port, dataPath("token"))
	return 0
}

// 启动装好的服务。macOS 上确认它是 launchd 启动的：停掉旧服务到登记新任务之间，插件可能正好让本机消息主机
// 直接启动了一个，它占着端口，launchd 的那个就退出了
func startInstalled(port int, token string, autostart bool) (string, error) {
	st, err := ensureService(port, token)
	if err != nil || runtime.GOOS != "darwin" || !autostart {
		return st, err
	}
	loaded, pid := serviceJob().state()
	if p := pingPort(port); loaded && p != nil && p.PID != pid {
		shutdownService(port, token)
		return ensureService(port, token)
	}
	return st, nil
}

// 复制本程序到固定位置。Windows 不能覆盖正在运行的程序：先把旧文件改名为 .old
func copySelf(target string) error {
	self := selfExe()
	if a, err := filepath.Abs(self); err == nil {
		if b, err := filepath.Abs(target); err == nil && strings.EqualFold(a, b) {
			return nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	src, err := os.Open(self)
	if err != nil {
		return err
	}
	defer src.Close()
	tmp := target + ".new"
	dst, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dst, src); err != nil {
		dst.Close()
		return err
	}
	if err := dst.Close(); err != nil {
		return err
	}
	if runtime.GOOS == "windows" {
		_ = os.Remove(target + ".old")
		if _, err := os.Stat(target); err == nil {
			if err := os.Rename(target, target+".old"); err != nil {
				return err
			}
		}
	}
	return os.Rename(tmp, target)
}

// macOS / Linux：各浏览器用户数据目录下的 NativeMessagingHosts（只写已存在的浏览器），以及指定的自定义用户数据目录
func hostDirs(extra []string) []string {
	home, _ := os.UserHomeDir()
	var root string
	var browsers []string
	if runtime.GOOS == "darwin" {
		root = filepath.Join(home, "Library", "Application Support")
		browsers = []string{"Google/Chrome", "Google/Chrome Beta", "Google/Chrome Dev", "Google/Chrome Canary", "Chromium", "Microsoft Edge", "BraveSoftware/Brave-Browser"}
	} else {
		root = filepath.Join(home, ".config")
		browsers = []string{"google-chrome", "google-chrome-beta", "google-chrome-unstable", "chromium", "microsoft-edge", "BraveSoftware/Brave-Browser"}
	}
	seen := map[string]bool{}
	var dirs []string
	add := func(d string) {
		if !seen[d] {
			seen[d] = true
			dirs = append(dirs, filepath.Join(d, "NativeMessagingHosts"))
		}
	}
	for _, b := range browsers {
		if fi, err := os.Stat(filepath.Join(root, b)); err == nil && fi.IsDir() {
			add(filepath.Join(root, b))
		}
	}
	if len(dirs) == 0 && len(extra) == 0 { // 还没运行过 Chrome：先放在默认位置
		add(filepath.Join(root, browsers[0]))
	}
	// tools/dev-browser.mjs 的开发浏览器使用独立的用户数据目录
	if fi, err := os.Stat(dataPath("chrome-dev-profile")); err == nil && fi.IsDir() {
		add(dataPath("chrome-dev-profile"))
	}
	for _, d := range extra {
		if abs, err := filepath.Abs(d); err == nil {
			add(abs)
		}
	}
	return dirs
}

func launchAgentPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Library", "LaunchAgents", hostName+".plist")
}

func linuxAutostartPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".config", "autostart", "browserbot-bridge.desktop")
}

func xmlEscape(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;").Replace(s)
}

func installAutostart(exe string) error {
	switch runtime.GOOS {
	case "darwin":
		env := ""
		if h := os.Getenv("BROWSERBOT_HOME"); h != "" {
			env = "\n  <key>EnvironmentVariables</key><dict><key>BROWSERBOT_HOME</key><string>" + xmlEscape(h) + "</string></dict>"
		}
		plist := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>` + hostName + `</string>
  <key>ProgramArguments</key><array><string>` + xmlEscape(exe) + `</string><string>serve</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>` + xmlEscape(dataPath("bridge.log")) + `</string>
  <key>StandardErrorPath</key><string>` + xmlEscape(dataPath("bridge.log")) + `</string>` + env + `
</dict>
</plist>
`
		if err := writeFileAtomic(launchAgentPath(), []byte(plist), 0o644); err != nil {
			return err
		}
		return serviceJob().register()
	case "windows":
		return exec.Command("reg", "add", winRunKey, "/v", "BrowserBotBridge", "/t", "REG_SZ", "/d", `"`+exe+`" serve --detach`, "/f").Run()
	default:
		desktop := "[Desktop Entry]\nType=Application\nName=BrowserBot local service\nExec=\"" + exe + "\" serve --detach\nNoDisplay=true\nX-GNOME-Autostart-enabled=true\n"
		return writeFileAtomic(linuxAutostartPath(), []byte(desktop), 0o644)
	}
}

func runUninstall() int {
	port := loadConfig().Port
	if port == 0 {
		port = defaultPort
	}
	switch runtime.GOOS {
	case "darwin":
		_ = serviceJob().remove()
		_ = os.Remove(launchAgentPath())
	case "windows":
		_ = exec.Command("reg", "delete", winRunKey, "/v", "BrowserBotBridge", "/f").Run()
		for _, key := range winBrowserKeys {
			_ = exec.Command("reg", "delete", `HKCU\`+key+`\`+hostName, "/f").Run()
		}
	default:
		_ = os.Remove(linuxAutostartPath())
	}
	if runtime.GOOS != "windows" {
		for _, dir := range hostDirs(nil) {
			_ = os.Remove(filepath.Join(dir, hostName+".json"))
		}
	}
	_ = os.Remove(dataPath("native", hostName+".json"))
	removeShortcuts()
	shutdownService(port, loadOrCreateToken())
	if runtime.GOOS != "windows" {
		_ = os.Remove(installedExe())
	}
	fmt.Printf("已卸载 BrowserBot 本机服务（token 与配置保留在 %s）\n", dataDir())
	return 0
}
