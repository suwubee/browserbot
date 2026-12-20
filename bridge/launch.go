package main

// 按需打开浏览器：有任务而插件没连上时，用记下的 Chrome 启动方式（程序路径 + 用户数据目录 / 配置文件）打开
// chrome-extension://<插件ID>/ui/connect.html，插件页面随即连上本服务，任务继续执行。
// Chrome 已在运行时，同一用户数据目录的新进程会把网址交给已运行的实例，不会重复启动。

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func (s *service) launchBrowser() bool {
	cfg := loadConfig()
	if cfg.AutoLaunch != nil && !*cfg.AutoLaunch {
		return false
	}
	if len(cfg.ExtensionIDs) == 0 {
		logf("还不知道插件 ID（插件连上过一次就会记住），无法自动打开浏览器")
		return false
	}
	s.mu.Lock()
	recent := time.Since(s.lastLaunch) < 45*time.Second
	if !recent {
		s.lastLaunch = time.Now()
	}
	s.mu.Unlock()
	if recent { // 刚打开过：继续等插件连上
		return true
	}
	exe, args := chromeCommand(cfg)
	if exe == "" {
		logf("找不到 Chrome，无法自动打开浏览器（可在 %s 的 chrome.path 中指定）", dataPath("config.json"))
		return false
	}
	url := fmt.Sprintf("chrome-extension://%s/ui/connect.html?port=%d", cfg.ExtensionIDs[0], s.port)
	if err := startDetached(exe, append(append([]string{}, args...), url), ""); err != nil {
		logf("打开浏览器失败：%v", err)
		return false
	}
	logf("插件未连接，已打开浏览器：%s", exe)
	return true
}

func chromeCommand(cfg config) (string, []string) {
	if cfg.Chrome != nil && fileExists(cfg.Chrome.Path) {
		return cfg.Chrome.Path, cfg.Chrome.Args
	}
	for _, p := range defaultChromePaths() {
		if fileExists(p) {
			return p, nil
		}
	}
	return "", nil
}

func fileExists(p string) bool {
	if p == "" {
		return false
	}
	fi, err := os.Stat(p)
	return err == nil && !fi.IsDir()
}

func defaultChromePaths() []string {
	home, _ := os.UserHomeDir()
	switch runtime.GOOS {
	case "darwin":
		var out []string
		for _, app := range []string{"Google Chrome.app/Contents/MacOS/Google Chrome", "Chromium.app/Contents/MacOS/Chromium", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "Brave Browser.app/Contents/MacOS/Brave Browser"} {
			out = append(out, "/Applications/"+app, filepath.Join(home, "Applications", app))
		}
		return out
	case "windows":
		var out []string
		for _, env := range []string{"ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"} {
			if d := os.Getenv(env); d != "" {
				out = append(out, filepath.Join(d, "Google", "Chrome", "Application", "chrome.exe"))
			}
		}
		for _, env := range []string{"ProgramFiles(x86)", "ProgramFiles"} {
			if d := os.Getenv(env); d != "" {
				out = append(out, filepath.Join(d, "Microsoft", "Edge", "Application", "msedge.exe"))
			}
		}
		return out
	default:
		var out []string
		for _, n := range []string{"google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"} {
			if p, err := exec.LookPath(n); err == nil {
				out = append(out, p)
			}
		}
		return out
	}
}

// 记录启动本主机的浏览器的程序路径与关键参数（用户数据目录、配置文件、静默参数、调试端口），以后按同样方式打开它
var keepFlags = []string{"--user-data-dir", "--profile-directory", silentFlag, "--remote-debugging-port"}

func (b *hostBrowser) launchCfg() *chromeCfg {
	if b == nil {
		return nil
	}
	var keep []string
	for _, a := range b.Args {
		for _, f := range keepFlags {
			if flagName(a) == f {
				keep = append(keep, a)
			}
		}
	}
	return &chromeCfg{Path: b.Path, Args: keep}
}

func looksLikeChrome(exe string) bool {
	b := strings.ToLower(filepath.Base(exe))
	for _, k := range []string{"chrome", "chromium", "msedge", "microsoft edge", "brave"} {
		if strings.Contains(b, k) {
			return true
		}
	}
	return false
}

// ps 输出的参数以空格连接：不以 -- 开头的片段并入前一个参数（路径里的空格），网址类片段单独成项
func splitFlags(s string) []string {
	var out []string
	for _, tok := range strings.Split(s, " ") {
		if tok == "" {
			continue
		}
		isURL := strings.Contains(tok, "://") || strings.HasPrefix(tok, "about:") || strings.HasPrefix(tok, "chrome:")
		if strings.HasPrefix(tok, "--") || len(out) == 0 || isURL || !strings.HasPrefix(out[len(out)-1], "--") {
			out = append(out, tok)
			continue
		}
		out[len(out)-1] += " " + tok
	}
	return out
}
