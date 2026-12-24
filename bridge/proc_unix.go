//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// 进程的父进程号、程序路径和启动参数（不含程序自己）
func procInfo(pid int) (ppid int, exe string, argv []string, ok bool) {
	if runtime.GOOS == "darwin" {
		ps := func(field string) string {
			out, err := exec.Command("ps", "-ww", "-o", field+"=", "-p", strconv.Itoa(pid)).Output()
			if err != nil {
				return ""
			}
			return strings.TrimSpace(string(out))
		}
		exe = ps("comm")
		if exe == "" {
			return 0, "", nil, false
		}
		ppid, _ = strconv.Atoi(ps("ppid"))
		return ppid, exe, splitFlags(strings.TrimPrefix(ps("args"), exe)), true
	}
	exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid))
	if err != nil {
		return 0, "", nil, false
	}
	exe = strings.TrimSuffix(exe, " (deleted)") // 浏览器自己更新过：原路径上已经是新版本
	if b, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid)); err == nil {
		if parts := strings.Split(strings.TrimRight(string(b), "\x00"), "\x00"); len(parts) > 1 {
			argv = parts[1:]
		} else if len(parts) == 1 { // Chrome 在 Linux 上会改写自己的命令行，参数之间变成空格
			if i := strings.Index(parts[0], " --"); i >= 0 {
				argv = splitFlags(parts[0][i+1:])
			}
		}
	}
	if b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid)); err == nil {
		s := string(b)
		if f := strings.Fields(s[strings.LastIndex(s, ")")+1:]); len(f) > 1 {
			ppid, _ = strconv.Atoi(f[1])
		}
	}
	return ppid, exe, argv, true
}

// 运行着这个程序的所有进程
func pidsOf(exe string) []int {
	var out []int
	if runtime.GOOS == "darwin" {
		b, _ := exec.Command("ps", "-axww", "-o", "pid=,comm=").Output()
		for _, line := range strings.Split(string(b), "\n") {
			id, comm, _ := strings.Cut(strings.TrimSpace(line), " ")
			if pid, err := strconv.Atoi(id); err == nil && strings.TrimSpace(comm) == exe {
				out = append(out, pid)
			}
		}
		return out
	}
	links, _ := filepath.Glob("/proc/[0-9]*/exe")
	for _, l := range links {
		if p, err := os.Readlink(l); err == nil && strings.TrimSuffix(p, " (deleted)") == exe {
			if pid, err := strconv.Atoi(strings.Split(l, "/")[2]); err == nil {
				out = append(out, pid)
			}
		}
	}
	return out
}

func desktopDir() string {
	home, _ := os.UserHomeDir()
	if runtime.GOOS != "darwin" {
		// 没有桌面目录时 xdg-user-dir 返回主目录
		if b, err := exec.Command("xdg-user-dir", "DESKTOP").Output(); err == nil {
			if d := strings.TrimSpace(string(b)); filepath.Clean(d) != filepath.Clean(home) {
				return d
			}
			return ""
		}
	}
	return filepath.Join(home, "Desktop")
}

func hideWindow(*exec.Cmd) {}

// 重启前问用户。文字作为参数传给脚本，不拼进脚本里
func askUser(t shortcutText) bool {
	if runtime.GOOS == "darwin" {
		return exec.Command("osascript", "-e", "on run a", "-e", "activate",
			"-e", "display dialog (item 1 of a) with title (item 2 of a) buttons {item 4 of a, item 3 of a} default button 2 cancel button 1 with icon caution",
			"-e", "end run", t.Ask, t.Name, orStr(t.OK, "OK"), orStr(t.Cancel, "Cancel")).Run() == nil
	}
	for _, c := range [][]string{
		{"zenity", "--question", "--no-markup", "--width=420", "--title=" + t.Name, "--text=" + t.Ask, "--ok-label=" + orStr(t.OK, "OK"), "--cancel-label=" + orStr(t.Cancel, "Cancel")},
		{"kdialog", "--title", t.Name, "--yes-label", orStr(t.OK, "OK"), "--no-label", orStr(t.Cancel, "Cancel"), "--yesno", t.Ask},
		{"xmessage", "-center", "-buttons", "OK:0,Cancel:1", t.Ask},
	} {
		if _, err := exec.LookPath(c[0]); err == nil {
			return exec.Command(c[0], c[1:]...).Run() == nil
		}
	}
	logf("桌面图标：没有可用的提示框程序（zenity / kdialog / xmessage），不能确认，没有重启")
	return false
}

func tellUser(title, msg string) {
	if runtime.GOOS == "darwin" {
		_ = exec.Command("osascript", "-e", "on run a", "-e", "activate",
			"-e", `display dialog (item 1 of a) with title (item 2 of a) buttons {"OK"} default button 1 with icon caution`, "-e", "end run", msg, title).Run()
		return
	}
	for _, c := range [][]string{{"zenity", "--error", "--no-markup", "--title=" + title, "--text=" + msg}, {"kdialog", "--title", title, "--error", msg}, {"xmessage", "-center", msg}} {
		if _, err := exec.LookPath(c[0]); err == nil {
			_ = exec.Command(c[0], c[1:]...).Run()
			return
		}
	}
}

// 已经退出、只是父进程还没收尾的（僵尸进程）不算活着
func pidAlive(pid int) bool {
	if err := syscall.Kill(pid, 0); err != nil && err != syscall.EPERM {
		return false
	}
	out, err := exec.Command("ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
	return err != nil || !strings.HasPrefix(strings.TrimSpace(string(out)), "Z")
}

// SIGTERM：Chromium 当作正常退出处理，会保存窗口和标签页
func quitBrowser(pid int, wait time.Duration) error {
	if err := syscall.Kill(pid, syscall.SIGTERM); err != nil {
		return err
	}
	if !waitExit(pid, wait) {
		return errStillRunning
	}
	return nil
}
