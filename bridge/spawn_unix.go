//go:build !windows

package main

import (
	"os"
	"os/exec"
	"syscall"
)

// 后台启动：新会话（脱离 Chrome / 终端，关闭它们时不会被一起结束），输出写日志
func startDetached(exe string, args []string, logPath string) error {
	cmd := exec.Command(exe, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	null, err := os.Open(os.DevNull)
	if err != nil {
		return err
	}
	defer null.Close()
	cmd.Stdin = null
	out := null
	if logPath != "" {
		if f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
			defer f.Close()
			out = f
		}
	} else if f, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0); err == nil {
		defer f.Close()
		out = f
	}
	cmd.Stdout, cmd.Stderr = out, out
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() { _ = cmd.Wait() }() // 服务一直在运行：它打开的浏览器退出后要收尾，否则留下僵尸进程
	return nil
}

func cleanupOldExe() {}
