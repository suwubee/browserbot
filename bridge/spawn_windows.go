//go:build windows

package main

import (
	"os"
	"os/exec"
	"syscall"
)

const (
	detachedProcess        = 0x00000008
	createNewProcessGroup  = 0x00000200
	createBreakawayFromJob = 0x01000000
)

// 后台启动：无控制台窗口；尽量脱离 Chrome 的作业对象（关闭浏览器时不会被一起结束），不允许时退回普通方式
func startDetached(exe string, args []string, logPath string) error {
	start := func(flags uint32) error {
		cmd := exec.Command(exe, args...)
		cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: flags, HideWindow: true}
		null, err := os.Open(os.DevNull)
		if err != nil {
			return err
		}
		defer null.Close()
		cmd.Stdin = null
		var out *os.File
		if logPath != "" {
			out, _ = os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		}
		if out == nil {
			out, _ = os.OpenFile(os.DevNull, os.O_WRONLY, 0)
		}
		if out != nil {
			defer out.Close()
			cmd.Stdout, cmd.Stderr = out, out
		}
		if err := cmd.Start(); err != nil {
			return err
		}
		return cmd.Process.Release()
	}
	if err := start(detachedProcess | createNewProcessGroup | createBreakawayFromJob); err == nil {
		return nil
	}
	return start(detachedProcess | createNewProcessGroup)
}

// 升级时运行中的程序会被改名为 .old：下次启动时清理
func cleanupOldExe() {
	_ = os.Remove(installedExe() + ".old")
}
