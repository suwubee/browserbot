package main

// 一键重启浏览器：插件经本机消息发来 restart，由本程序找到启动它的那个浏览器（不管是 Chrome、Edge 还是 Brave），
// 另起一个脱离浏览器的进程，让浏览器正常退出，再用原来的程序、原来的参数加上静默参数打开，并恢复上次的窗口。
// 只认启动本程序的浏览器（父进程），不会去动别的浏览器或别的配置；浏览器不肯退出时（网页弹窗拦着）不强制结束。

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"
	"time"
)

const silentFlag = "--silent-debugger-extension-api"

type hostBrowser struct {
	PID    int      `json:"pid"`
	Path   string   `json:"path"`
	Args   []string `json:"args"`
	Silent bool     `json:"silent"`
}

// 启动本程序的浏览器。Windows 上浏览器可能经 cmd.exe 启动本机消息主机，所以往上多找几层
func findHostBrowser() *hostBrowser {
	pid := os.Getppid()
	for i := 0; i < 4 && pid > 1; i++ {
		ppid, exe, argv, ok := procInfo(pid)
		if !ok {
			return nil
		}
		if looksLikeChrome(exe) {
			return &hostBrowser{PID: pid, Path: exe, Args: argv, Silent: hasFlag(argv, silentFlag)}
		}
		pid = ppid
	}
	return nil
}

func flagName(a string) string {
	name, _, _ := strings.Cut(a, "=")
	return name
}

func hasFlag(argv []string, name string) bool {
	for _, a := range argv {
		if flagName(a) == name {
			return true
		}
	}
	return false
}

// 告诉插件的信息：不含完整参数（里面可能有代理密码之类的内容）
func (b *hostBrowser) info() map[string]any {
	if b == nil {
		return nil
	}
	return map[string]any{"pid": b.PID, "path": b.Path, "silent": b.Silent}
}

// 只对那一次启动有意义的参数，重新打开时不带：管道调试（没有管道可接）、后台启动（不会出现窗口）、上次的恢复参数等
var dropOnRestart = map[string]bool{
	silentFlag: true, "--restore-last-session": true, "--restart": true, "--no-startup-window": true,
	"--remote-debugging-pipe": true, "--win-session-start": true, "--type": true, "--app": true, "--app-id": true,
	"--new-window": true, "--incognito": true, "--inprivate": true,
}

// 保留用户原来的启动参数（用户数据目录、配置文件、代理等），去掉网址（窗口会恢复，不用再开一遍）和上面那些，再加静默参数
func relaunchArgs(argv []string) []string {
	var out []string
	inSwitches := false
	for _, a := range argv {
		switch flagName(a) {
		case "--flag-switches-begin": // chrome://flags 的设置，浏览器启动时自己会再加
			inSwitches = true
			continue
		case "--flag-switches-end":
			inSwitches = false
			continue
		case "--single-argument": // 后面整段都是网址
			return append(out, silentFlag, "--restore-last-session")
		}
		if inSwitches || !strings.HasPrefix(a, "--") || a == "--" || dropOnRestart[flagName(a)] {
			continue
		}
		out = append(out, a)
	}
	return append(out, silentFlag, "--restore-last-session")
}

type relaunchPlan struct {
	PID  int      `json:"pid"`
	Path string   `json:"path"`
	Args []string `json:"args"`
}

// 安排重启：写下计划，另起一个进程执行（本程序会随浏览器退出而结束）
func scheduleRestart(b *hostBrowser) error {
	if b == nil {
		return errors.New("认不出启动本服务的浏览器，无法自动重启")
	}
	plan := relaunchPlan{PID: b.PID, Path: b.Path, Args: relaunchArgs(b.Args)}
	data, _ := json.Marshal(plan)
	file := dataPath("relaunch.json")
	if err := writeFileAtomic(file, data, 0o600); err != nil {
		return err
	}
	return startDetached(selfExe(), []string{"relaunch", "--plan", file}, dataPath("bridge.log"))
}

func runRelaunch(c cli) int {
	file := c.str("plan", dataPath("relaunch.json"))
	data, err := os.ReadFile(file)
	_ = os.Remove(file)
	var plan relaunchPlan
	if err != nil || json.Unmarshal(data, &plan) != nil || plan.PID <= 1 || !looksLikeChrome(plan.Path) {
		logf("重启浏览器：没有可用的计划")
		return 1
	}
	// 进程号可能已经被别的程序用了：程序对得上才让它退出
	if _, exe, _, ok := procInfo(plan.PID); !ok || exe != plan.Path {
		logf("重启浏览器：进程 %d 已经不是 %s", plan.PID, plan.Path)
		return 1
	}
	if err := relaunch(plan); err != nil {
		logf("重启浏览器：%v", err)
		return 1
	}
	return 0
}

// 让浏览器正常退出，再按计划打开
func relaunch(plan relaunchPlan) error {
	logf("重启浏览器：请 %s（进程 %d）退出", plan.Path, plan.PID)
	rememberSilent(plan.Path, plan.Args)
	// Chrome 隔两三秒才把标签页的变化写到磁盘，收到退出信号时不补写：刚打开的页面要等一等才能恢复。
	// 也让插件先收到答复、存好标签页列表
	time.Sleep(3 * time.Second)
	if err := quitBrowser(plan.PID, envDuration("BROWSERBOT_QUIT_WAIT", 60*time.Second)); err != nil {
		return err
	}
	time.Sleep(500 * time.Millisecond) // 配置目录的锁、子进程收尾
	if err := openBrowser(plan.Path, plan.Args); err != nil {
		return fmt.Errorf("重新打开失败：%w", err)
	}
	logf("重启浏览器：已用静默参数重新打开")
	return nil
}

// 浏览器刚退出时别的 AI 正好有任务，服务会自己去打开浏览器：先记下静默参数，那样打开的也是静默的
func rememberSilent(path string, args []string) {
	cfg := loadConfig()
	cfg.Chrome = (&hostBrowser{Path: path, Args: append(without(args, silentFlag), silentFlag)}).launchCfg()
	if err := saveConfig(cfg); err != nil {
		logf("记不下浏览器的启动方式：%v", err)
	}
}

func waitExit(pid int, d time.Duration) bool {
	for end := time.Now().Add(d); time.Now().Before(end); time.Sleep(150 * time.Millisecond) {
		if !pidAlive(pid) {
			return true
		}
	}
	return !pidAlive(pid)
}

// macOS 经 open 打开：由系统启动应用，权限（麦克风、屏幕录制等）算在浏览器自己头上；-n 避免只是激活另一个正在运行的同名浏览器
func openBrowser(exe string, args []string) error {
	if app := macApp(exe); app != "" {
		a := []string{"-n", "-a", app}
		for _, k := range []string{"BROWSERBOT_HOME", "BROWSERBOT_DESKTOP"} {
			if v := os.Getenv(k); v != "" {
				a = append(a, "--env", k+"="+v)
			}
		}
		return startDetached("/usr/bin/open", append(append(a, "--args"), args...), "")
	}
	return startDetached(exe, args, "")
}

// 程序所在的 .app；不是 macOS 应用时为空
func macApp(exe string) string {
	if i := strings.Index(exe, ".app/Contents/MacOS/"); runtime.GOOS == "darwin" && i > 0 {
		return exe[:i+4]
	}
	return ""
}

var errStillRunning = fmt.Errorf("浏览器没有退出（可能有网页在询问是否离开），没有强制结束它")
