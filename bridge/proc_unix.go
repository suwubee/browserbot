//go:build !windows

package main

import (
	"fmt"
	"os"
	"os/exec"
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

func pidAlive(pid int) bool {
	err := syscall.Kill(pid, 0)
	return err == nil || err == syscall.EPERM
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
