package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// 真的登记到 launchd，但用单独的名字，不碰正在使用的服务。程序收到结束信号后过 1 秒才退出
func testJob(t *testing.T) launchJob {
	if runtime.GOOS != "darwin" {
		t.Skip("只有 macOS 有 launchd")
	}
	j := launchJob{label: "com.browserbot.test", plist: filepath.Join(t.TempDir(), "com.browserbot.test.plist")}
	if exec.Command("launchctl", "print", j.domain()).Run() != nil {
		t.Skip("没有登录图形界面")
	}
	plist := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>` + j.label + `</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string>
    <string>trap 'sleep 1; exit 0' TERM; while :; do sleep 0.1; done</string></array>
  <key>RunAtLoad</key><true/>
</dict></plist>`
	if err := os.WriteFile(j.plist, []byte(plist), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := j.remove(); err != nil {
			t.Error(err)
		}
	})
	return j
}

func waitPid(j launchJob) int {
	for i := 0; i < 50; i++ {
		if _, pid := j.state(); pid > 0 {
			return pid
		}
		time.Sleep(100 * time.Millisecond)
	}
	return 0
}

// 旧程序还在收尾时更新：每次都要登记上，并且换成新的进程
func TestReplaceRunningJob(t *testing.T) {
	j := testJob(t)
	last := 0
	for i := 0; i < 3; i++ {
		if err := j.register(); err != nil {
			t.Fatalf("第 %d 次：%v", i+1, err)
		}
		pid := waitPid(j)
		if pid == 0 || pid == last {
			t.Fatalf("第 %d 次：进程 %d，上一次 %d", i+1, pid, last)
		}
		last = pid
		time.Sleep(300 * time.Millisecond) // 让 sh 设好 trap
	}
	if err := j.remove(); err != nil {
		t.Fatal(err)
	}
	if loaded, _ := j.state(); loaded || pidAlive(last) {
		t.Error("注销后任务或进程还在")
	}
}

// 登记不上时要报错，不能当成成功
func TestRegisterFailure(t *testing.T) {
	j := testJob(t)
	if err := os.WriteFile(j.plist, []byte("不是 plist"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := j.register(); err == nil || !strings.Contains(err.Error(), j.label) {
		t.Errorf("应报错：%v", err)
	}
}
