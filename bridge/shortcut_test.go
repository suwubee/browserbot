package main

import (
	"bytes"
	"encoding/json"
	"image/png"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestSafeName(t *testing.T) {
	for in, want := range map[string]string{
		"Google Chrome 静默启动": "Google Chrome 静默启动", "a/b:c*\n..": "a b c", "  ": "BrowserBot", "../../x": "x",
	} {
		if got := safeName(in); got != want {
			t.Errorf("%q → %q，应为 %q", in, got, want)
		}
	}
}

func TestIconImages(t *testing.T) {
	cfg, err := png.DecodeConfig(bytes.NewReader(iconPNG))
	if err != nil || cfg.Width != 256 || cfg.Height != 256 {
		t.Fatalf("icon.png 应为 256×256：%v %v", cfg, err)
	}
	if b := icns(iconPNG); len(b) != len(iconPNG)+16 || !bytes.HasSuffix(b, iconPNG) {
		t.Error("icns 长度不对")
	}
	if b := ico(iconPNG); len(b) != len(iconPNG)+22 || !bytes.Equal(b[22:], iconPNG) {
		t.Error("ico 长度不对")
	}
}

// 路径里的引号、空格、$ 不能变成命令
func TestMacLauncherQuoting(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip()
	}
	args := []string{"it's", "$(id)", "a b", "`x`"}
	f := filepath.Join(t.TempDir(), "start")
	if err := os.WriteFile(f, []byte(macLauncher("/usr/bin/printf", append([]string{"%s|"}, args...))), 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command(f).Output(); err != nil || string(out) != strings.Join(args, "|")+"|" {
		t.Errorf("%q %v", out, err)
	}
}

func TestDesktopEntry(t *testing.T) {
	got := desktopEntry("/a b/$x", []string{"silent", "50%"}, "/i.png", "名字\nExec=evil")
	if !strings.Contains(got, `Exec="/a b/\\$x" "silent" "50%%"`) || strings.Contains(got, "\nExec=evil") {
		t.Error(got)
	}
}

func TestMakeShortcut(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("要用 PowerShell")
	}
	home, desk := t.TempDir(), t.TempDir()
	t.Setenv("BROWSERBOT_HOME", home)
	t.Setenv("BROWSERBOT_DESKTOP", desk)
	b := &hostBrowser{Path: "/x/Google Chrome", Args: []string{"--user-data-dir=/p q", "--proxy-server=u:p@h", silentFlag}}
	file, err := makeShortcut(b, shortcutText{Name: "测试 <1> & 'x'", Ask: "?"})
	if err != nil || filepath.Dir(file) != desk {
		t.Fatal(file, err)
	}
	if again, err := makeShortcut(b, shortcutText{Name: "测试 <1> & 'x'"}); err != nil || again != file {
		t.Errorf("再生成一次应覆盖同一个：%s %v", again, err)
	}
	other := &hostBrowser{Path: "/x/Google Chrome"}
	if f2, err := makeShortcut(other, shortcutText{Name: "测试 <1> & 'x'"}); err != nil || f2 == file {
		t.Errorf("别的用户数据目录不能覆盖：%s %v", f2, err)
	}
	key := (&shortcut{Path: b.Path, Args: b.Args}).key()
	s, err := loadShortcut(key)
	if err != nil || strings.Join(s.Args, " ") != "--user-data-dir=/p q" || s.File != file {
		t.Errorf("%+v %v", s, err)
	}
	if runtime.GOOS == "darwin" {
		if out, err := exec.Command("plutil", "-lint", filepath.Join(file, "Contents/Info.plist")).CombinedOutput(); err != nil {
			t.Errorf("%s", out)
		}
	}
	removeShortcuts()
	if l, _ := os.ReadDir(desk); len(l) != 0 {
		t.Errorf("卸载后应删掉图标：%v", l)
	}
	if _, err := loadShortcut("../../etc"); err == nil {
		t.Error("编号要校验")
	}
}

func TestShortcutOnlyForBrowsers(t *testing.T) {
	if f, err := shortcutForPID(os.Getpid(), shortcutText{Name: "x"}); err == nil {
		t.Errorf("不是浏览器的进程不能生成图标：%s", f)
	}
}

func TestSaveTabs(t *testing.T) {
	t.Setenv("BROWSERBOT_HOME", t.TempDir())
	connected, calls := false, ""
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/status" {
			writeJSON(w, 200, map[string]any{"connected": connected})
			return
		}
		var p struct{ Path string }
		_ = json.NewDecoder(r.Body).Decode(&p)
		calls += r.URL.Path + " " + p.Path
	}))
	defer srv.Close()
	u, _ := url.Parse(srv.URL)
	c := cli{flags: map[string][]string{"port": {u.Port()}}}
	if saveTabs(c, "/x/chrome"); calls != "" {
		t.Error("插件没连上时不能调用接口（会让服务去打开浏览器）：" + calls)
	}
	connected = true
	if saveTabs(c, "/x/chrome"); calls != "/api/prepareRestart /x/chrome" {
		t.Error(calls)
	}
}

func TestFindBrowser(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if r, err := filepath.EvalSymlinks(exe); err == nil && runtime.GOOS != "darwin" {
		exe = r
	}
	if b := findBrowser(exe, nil); b == nil || b.PID != os.Getpid() || b.Silent {
		t.Errorf("应找到自己：%+v", b)
	}
	if b := findBrowser(exe, []string{"--user-data-dir=/other"}); b != nil {
		t.Errorf("用户数据目录不同，不是同一个：%+v", b)
	}
}
