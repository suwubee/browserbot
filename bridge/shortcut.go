package main

// 桌面图标：插件设置页点「生成桌面图标」，经本机消息发来 shortcut，由本程序在桌面放一个双击就能用的图标
// （macOS 是 .app，Windows 是快捷方式，Linux 是 .desktop）。双击后运行 `browserbot-bridge silent --shortcut <编号>`：
//   - 浏览器没开：带静默参数打开
//   - 开着、已经是静默的：切到前台
//   - 开着、不是静默的：先问用户，同意后让它正常退出，再静默打开并恢复窗口和标签页
// 图标只对应生成它的那个浏览器和用户数据目录。界面文字由插件按当前语言传来，和浏览器信息一起存在 ~/.browserbot/shortcuts/。

import (
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

//go:embed icon.png
var iconPNG []byte // 256×256，由 tools/make-icons.mjs 生成

type shortcutText struct {
	Name   string `json:"name"`   // 图标的名字，也是提示框的标题
	Ask    string `json:"ask"`    // 重启前的确认
	OK     string `json:"ok"`     // 确认按钮
	Cancel string `json:"cancel"` // 取消按钮
	Failed string `json:"failed"` // 浏览器没有退出
}

type shortcut struct {
	Path string       `json:"path"`           // 浏览器程序
	Args []string     `json:"args,omitempty"` // 用户数据目录、配置文件等，不含静默参数
	File string       `json:"file,omitempty"` // 生成的图标
	Text shortcutText `json:"text"`

	yes bool // --yes：不问、出错也不弹框（测试和脚本用）
}

func (s *shortcut) key() string {
	h := sha256.Sum256([]byte(s.Path + "\x00" + flagValue(s.Args, "--user-data-dir")))
	return hex.EncodeToString(h[:4])
}

func shortcutFile(key string) string { return dataPath("shortcuts", key+".json") }

var shortcutKeyRe = regexp.MustCompile(`^[0-9a-f]{8}$`)

func loadShortcut(key string) (*shortcut, error) {
	if !shortcutKeyRe.MatchString(key) {
		return nil, errors.New("图标编号不正确")
	}
	b, err := os.ReadFile(shortcutFile(key))
	if err != nil {
		return nil, err
	}
	var s shortcut
	if err := json.Unmarshal(b, &s); err != nil {
		return nil, err
	}
	if !looksLikeChrome(s.Path) {
		return nil, errors.New("图标对应的不是浏览器")
	}
	return &s, nil
}

func flagValue(argv []string, name string) string {
	for _, a := range argv {
		if k, v, _ := strings.Cut(a, "="); k == name {
			return v
		}
	}
	return ""
}

func without(argv []string, name string) []string {
	var out []string
	for _, a := range argv {
		if flagName(a) != name {
			out = append(out, a)
		}
	}
	return out
}

// ---------- 生成 ----------

// 文件名里不能用的字符去掉；太长截断
func safeName(s string) string {
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || strings.ContainsRune(`/\:*?"<>|`, r) {
			return ' '
		}
		return r
	}, s)
	s = strings.Trim(strings.Join(strings.Fields(s), " "), ". ")
	if r := []rune(s); len(r) > 60 {
		s = strings.TrimSpace(string(r[:60]))
	}
	if s == "" {
		return "BrowserBot"
	}
	return s
}

// 本机消息主机收到插件的请求后，交给后台服务生成。macOS 上 Chrome 启动的程序（包括本机消息主机）写出的文件都带
// 「来自网络」标记（com.apple.quarantine），带标记的未签名应用双击时会被系统拦下；由系统启动的服务写出的是普通本地文件
func requestShortcut(b *hostBrowser, text shortcutText) (string, error) {
	if b == nil {
		return "", errors.New("认不出启动本服务的浏览器，无法生成图标")
	}
	port, token := resolvePort(cli{}), loadOrCreateToken()
	if _, err := ensureService(port, token); err != nil {
		return "", err
	}
	// 第一次写桌面时 macOS 会问用户是否允许，等用户回答
	out, ok, err := callService(port, token, http.MethodPost, "/shortcut", map[string]any{"pid": b.PID, "text": text}, 3*time.Minute)
	if err != nil {
		return "", err
	}
	var r struct{ File, Error string }
	_ = json.Unmarshal(out, &r)
	if !ok || r.File == "" {
		return "", errors.New(orStr(r.Error, "本机服务没有生成图标"))
	}
	return r.File, nil
}

// 服务收到的请求：只给进程号，浏览器的程序和参数由服务自己查，不接受任意程序路径
func shortcutForPID(pid int, text shortcutText) (string, error) {
	_, exe, argv, ok := procInfo(pid)
	if !ok || !looksLikeChrome(exe) || hasFlag(argv, "--type") {
		return "", errors.New("这个进程不是浏览器")
	}
	file, err := makeShortcut(&hostBrowser{PID: pid, Path: exe, Args: argv}, text)
	if err == nil && runtime.GOOS == "darwin" && exec.Command("xattr", "-p", "com.apple.quarantine", file).Run() == nil {
		_ = os.RemoveAll(file)
		return "", errors.New("本机服务是由浏览器启动的，它生成的图标会被 macOS 拦下。请重新运行一次安装命令（不带 --no-autostart），让系统来启动服务")
	}
	return file, err
}

func makeShortcut(b *hostBrowser, text shortcutText) (string, error) {
	s := &shortcut{Path: b.Path, Args: without(b.launchCfg().Args, silentFlag), Text: text}
	key := s.key()
	old, _ := loadShortcut(key)
	exe := installedExe()
	if !fileExists(exe) {
		exe = selfExe()
	}
	args := []string{"silent", "--shortcut", key}
	if h := os.Getenv("BROWSERBOT_HOME"); h != "" {
		args = append(args, "--home", h)
	}
	var err error
	for _, dir := range shortcutDirs() {
		file := filepath.Join(dir, safeName(text.Name)+shortcutExt)
		for i := 2; pathExists(file) && (old == nil || old.File != file); i++ { // 同名的别的东西不覆盖
			file = filepath.Join(dir, fmt.Sprintf("%s %d%s", safeName(text.Name), i, shortcutExt))
		}
		if err = writeShortcut(file, key, exe, args, text); err == nil {
			s.File = file
			break
		}
		logf("生成图标：%s 写不进去：%v", dir, err)
	}
	if s.File == "" {
		return "", err
	}
	data, _ := json.MarshalIndent(s, "", "  ")
	return s.File, writeFileAtomic(shortcutFile(key), data, 0o600)
}

func pathExists(p string) bool { _, err := os.Lstat(p); return err == nil }

var shortcutExt = map[string]string{"darwin": ".app", "windows": ".lnk"}[runtime.GOOS] + map[bool]string{true: ".desktop"}[runtime.GOOS != "darwin" && runtime.GOOS != "windows"]

// 依次尝试的位置：桌面；桌面写不进去时（macOS 上用户没允许访问「桌面」）放到用户自己的应用程序目录
func shortcutDirs() []string {
	home, _ := os.UserHomeDir()
	desktop := os.Getenv("BROWSERBOT_DESKTOP") // 测试用：不碰真实的桌面
	if desktop == "" {
		desktop = desktopDir()
	}
	var dirs []string
	if _, err := os.Stat(desktop); desktop != "" && !errors.Is(err, os.ErrNotExist) {
		dirs = append(dirs, desktop)
	}
	switch runtime.GOOS {
	case "darwin":
		dirs = append(dirs, filepath.Join(home, "Applications"))
	case "windows":
	default:
		dirs = append(dirs, linuxAppsDir())
	}
	return dirs
}

func linuxAppsDir() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(envOr("XDG_DATA_HOME", filepath.Join(home, ".local", "share")), "applications")
}

func writeShortcut(file, key, exe string, args []string, text shortcutText) error {
	switch runtime.GOOS {
	case "darwin":
		return writeMacApp(file, key, exe, args, text.Name)
	case "windows":
		return writeWinLink(file, exe, args)
	default:
		return writeDesktopEntry(file, key, exe, args, text.Name)
	}
}

// 内容没变就不动它
func writeIfChanged(path string, data []byte, perm os.FileMode) error {
	if b, err := os.ReadFile(path); err == nil && bytes.Equal(b, data) {
		return os.Chmod(path, perm)
	}
	return writeFileAtomic(path, data, perm)
}

func shQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

func macLauncher(exe string, args []string) string {
	q := []string{shQuote(exe)}
	for _, a := range args {
		q = append(q, shQuote(a))
	}
	return "#!/bin/sh\nexec " + strings.Join(q, " ") + "\n"
}

// 主程序是脚本：系统看不出它支持哪种芯片，会要求安装 Rosetta，所以写明 LSArchitecturePriority
func macPlist(key, name string) string {
	str := func(k, v string) string { return "  <key>" + k + "</key><string>" + xmlEscape(v) + "</string>\n" }
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
` + str("CFBundleIdentifier", "com.browserbot.silent."+key) + str("CFBundleName", name) + str("CFBundleDisplayName", name) +
		str("CFBundleExecutable", "start") + str("CFBundleIconFile", "icon") + str("CFBundlePackageType", "APPL") +
		str("CFBundleShortVersionString", "1.0") + str("CFBundleVersion", "1") + `  <key>LSUIElement</key><true/>
  <key>LSArchitecturePriority</key><array><string>arm64</string><string>x86_64</string></array>
</dict>
</plist>
`
}

func writeMacApp(app, key, exe string, args []string, name string) error {
	for _, f := range []struct {
		path string
		data []byte
		perm os.FileMode
	}{
		{"Contents/MacOS/start", []byte(macLauncher(exe, args)), 0o755},
		{"Contents/Resources/icon.icns", icns(iconPNG), 0o644},
		{"Contents/Info.plist", []byte(macPlist(key, name)), 0o644},
	} {
		if err := writeIfChanged(filepath.Join(app, f.path), f.data, f.perm); err != nil {
			return err
		}
	}
	now := time.Now()
	_ = os.Chtimes(app, now, now) // 让访达重新读图标
	return nil
}

// icns 里直接放 PNG：ic08 = 256×256
func icns(png []byte) []byte {
	b := append([]byte("icns"), 0, 0, 0, 0)
	b = append(append(b, "ic08"...), 0, 0, 0, 0)
	b = append(b, png...)
	binary.BigEndian.PutUint32(b[4:], uint32(len(b)))
	binary.BigEndian.PutUint32(b[12:], uint32(len(png)+8))
	return b
}

// ico 里直接放 PNG（Windows Vista 起支持）：宽高写 0 表示 256
func ico(png []byte) []byte {
	b := []byte{0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 32, 0}
	b = binary.LittleEndian.AppendUint32(b, uint32(len(png)))
	b = binary.LittleEndian.AppendUint32(b, 22)
	return append(b, png...)
}

// 快捷方式由系统自带的 WScript.Shell 生成。值经环境变量传，不拼进命令里
const winLinkScript = `$ErrorActionPreference='Stop'
$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:BB_TMP)
$s.TargetPath=$env:BB_EXE
$s.Arguments=$env:BB_ARGS
$s.WorkingDirectory=$env:BB_DIR
$s.IconLocation=$env:BB_ICON
$s.WindowStyle=7
$s.Save()`

func writeWinLink(file, exe string, args []string) error {
	icon := dataPath("shortcuts", "icon.ico")
	if err := writeIfChanged(icon, ico(iconPNG), 0o644); err != nil {
		return err
	}
	tmp := dataPath("shortcuts", "new.lnk") // WScript.Shell 存不了系统代码页以外的文件名：先用英文名，再改名
	cmd := exec.Command("powershell", "-NoProfile", "-NonInteractive", "-Command", winLinkScript)
	hideWindow(cmd)
	cmd.Env = append(os.Environ(), "BB_TMP="+tmp, "BB_EXE="+exe, "BB_ARGS="+winArgs(append(args, "--detach")), "BB_DIR="+filepath.Dir(exe), "BB_ICON="+icon+",0")
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("%v %s", err, bytes.TrimSpace(out))
	}
	data, err := os.ReadFile(tmp)
	if err != nil {
		return err
	}
	_ = os.Remove(tmp)
	return writeFileAtomic(file, data, 0o644)
}

func winArgs(args []string) string {
	q := make([]string, len(args))
	for i, a := range args {
		if q[i] = a; strings.ContainsAny(a, " \t") {
			q[i] = `"` + a + `"`
		}
	}
	return strings.Join(q, " ")
}

func desktopEntry(exe string, args []string, icon, name string) string {
	esc := strings.NewReplacer(`\`, `\\\\`, `"`, `\\"`, "`", "\\\\`", "$", `\\$`, "%", "%%")
	q := []string{`"` + esc.Replace(exe) + `"`}
	for _, a := range args {
		q = append(q, `"`+esc.Replace(a)+`"`)
	}
	return "[Desktop Entry]\nType=Application\nName=" + strings.Join(strings.Fields(name), " ") + "\nExec=" + strings.Join(q, " ") + "\nIcon=" + icon + "\nTerminal=false\nCategories=Network;\n"
}

// 应用菜单里总是放一份：不少桌面环境不显示桌面图标
func writeDesktopEntry(file, key, exe string, args []string, name string) error {
	icon := dataPath("shortcuts", "icon.png")
	if err := writeIfChanged(icon, iconPNG, 0o644); err != nil {
		return err
	}
	entry := []byte(desktopEntry(exe, args, icon, name))
	if os.Getenv("BROWSERBOT_DESKTOP") == "" {
		if err := writeIfChanged(filepath.Join(linuxAppsDir(), "browserbot-silent-"+key+".desktop"), entry, 0o755); err != nil {
			return err
		}
	}
	if filepath.Dir(file) == linuxAppsDir() {
		return nil
	}
	if err := writeIfChanged(file, entry, 0o755); err != nil {
		return err
	}
	_ = exec.Command("gio", "set", file, "metadata::trusted", "true").Run() // GNOME：允许双击启动
	return nil
}

// 卸载时删掉生成过的图标（只删确实是本程序生成的）
func removeShortcuts() {
	files, _ := filepath.Glob(dataPath("shortcuts", "*.json"))
	for _, f := range files {
		key := strings.TrimSuffix(filepath.Base(f), ".json")
		s, err := loadShortcut(key)
		if err != nil {
			continue
		}
		if runtime.GOOS == "darwin" {
			if b, err := os.ReadFile(filepath.Join(s.File, "Contents/Info.plist")); err == nil && strings.Contains(string(b), "com.browserbot.silent."+key) {
				_ = os.RemoveAll(s.File)
			}
		} else if filepath.Ext(s.File) == shortcutExt {
			_ = os.Remove(s.File)
			_ = os.Remove(filepath.Join(linuxAppsDir(), "browserbot-silent-"+key+".desktop"))
		}
	}
	_ = os.RemoveAll(dataPath("shortcuts"))
}

// ---------- 双击之后 ----------

// 正在运行的同一个浏览器：程序相同、用户数据目录相同，并且是主进程
func findBrowser(path string, args []string) *hostBrowser {
	for _, pid := range pidsOf(path) {
		_, exe, argv, ok := procInfo(pid)
		if ok && samePath(exe, path) && !hasFlag(argv, "--type") && samePath(flagValue(argv, "--user-data-dir"), flagValue(args, "--user-data-dir")) {
			return &hostBrowser{PID: pid, Path: exe, Args: argv, Silent: hasFlag(argv, silentFlag)}
		}
	}
	return nil
}

func samePath(a, b string) bool {
	if a != "" {
		a = filepath.Clean(a)
	}
	if b != "" {
		b = filepath.Clean(b)
	}
	return a == b || runtime.GOOS == "windows" && strings.EqualFold(a, b)
}

func runSilent(c cli) int {
	if h := c.str("home", ""); h != "" {
		os.Setenv("BROWSERBOT_HOME", h)
	}
	key := c.str("shortcut", "")
	if c.has("detach") { // Windows：图标启动的是控制台程序，马上换成没有窗口的后台进程
		args := []string{"silent", "--shortcut", key}
		if h := c.str("home", ""); h != "" {
			args = append(args, "--home", h)
		}
		if err := startDetached(selfExe(), args, dataPath("bridge.log")); err != nil {
			return 1
		}
		return 0
	}
	if f, err := os.OpenFile(dataPath("bridge.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
		os.Stderr = f
	}
	s, err := loadShortcut(key)
	if err != nil {
		logf("桌面图标：%v", err)
		return 1
	}
	s.yes = c.has("yes")
	b := findBrowser(s.Path, s.Args)
	if b != nil && b.Silent {
		if app := macApp(s.Path); app != "" && flagValue(s.Args, "--user-data-dir") == "" {
			err = exec.Command("/usr/bin/open", "-a", app).Run()
		} else { // 交给正在运行的那个：它会打开一个新窗口
			err = openBrowser(s.Path, s.Args)
		}
		return s.done("切到前台", err)
	}
	if b == nil {
		rememberSilent(s.Path, s.Args)
		return s.done("静默打开", openBrowser(s.Path, append(s.Args, silentFlag)))
	}
	if !s.yes && !askUser(s.Text) {
		return 0
	}
	if b = findBrowser(s.Path, s.Args); b == nil { // 确认期间用户自己退出了
		return s.done("静默打开", openBrowser(s.Path, relaunchArgs(s.Args)))
	}
	saveTabs(c, b.Path)
	return s.done("静默重启", relaunch(relaunchPlan{PID: b.PID, Path: b.Path, Args: relaunchArgs(b.Args)}))
}

func (s *shortcut) done(what string, err error) int {
	if err == nil {
		logf("桌面图标：%s %s", what, s.Path)
		return 0
	}
	logf("桌面图标：%s失败：%v", what, err)
	if s.yes {
		return 1
	}
	msg := err.Error()
	if errors.Is(err, errStillRunning) && s.Text.Failed != "" {
		msg = s.Text.Failed
	}
	tellUser(s.Text.Name, msg)
	return 1
}

// 请插件存下标签页列表，重新打开后由它核对、补上缺的。插件没连着就跳过：浏览器自己也会恢复上次的窗口
func saveTabs(c cli, path string) {
	port, token := resolvePort(c), loadOrCreateToken()
	var st struct {
		Connected bool `json:"connected"`
	}
	// 先看连没连上：没连上时调用插件接口会让服务去打开浏览器
	if b, ok, _ := callService(port, token, http.MethodGet, "/status", nil, 3*time.Second); !ok || json.Unmarshal(b, &st) != nil || !st.Connected {
		return
	}
	if _, ok, _ := callService(port, token, http.MethodPost, "/api/prepareRestart", map[string]any{"path": path}, 3*time.Second); !ok {
		logf("桌面图标：插件没有存下标签页列表，由浏览器自己恢复")
	}
}

// 请求本机服务；ok 表示返回 200
func callService(port int, token, method, path string, body any, timeout time.Duration) (out []byte, ok bool, err error) {
	data, _ := json.Marshal(body)
	req, _ := http.NewRequest(method, fmt.Sprintf("http://127.0.0.1:%d%s", port, path), bytes.NewReader(data))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: timeout}).Do(req)
	if err != nil {
		return nil, false, err
	}
	defer resp.Body.Close()
	out, err = io.ReadAll(resp.Body)
	return out, resp.StatusCode == http.StatusOK, err
}

func orStr(s, def string) string {
	if s == "" {
		return def
	}
	return s
}
