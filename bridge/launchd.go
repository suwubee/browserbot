package main

// macOS：把服务登记给 launchd（登录后自动运行，也由它启动，见 startWithLaunchd）。
//
// 注销（bootout）是异步的：命令返回时旧任务往往还在收尾，紧接着登记同名任务会失败，
// 结果旧的没了、新的也没登记上。所以要等旧任务真正消失再登记。
// 是否成功以能不能查到任务为准：launchctl load 失败时退出码也是 0，不能拿来判断。

import (
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type launchJob struct{ label, plist string }

func serviceJob() launchJob { return launchJob{hostName, launchAgentPath()} }

func (j launchJob) domain() string { return "gui/" + strconv.Itoa(os.Getuid()) }
func (j launchJob) target() string { return j.domain() + "/" + j.label }

var launchPidRe = regexp.MustCompile(`(?m)^\s*pid = (\d+)\s*$`)

// 任务是否已登记；正在运行时 pid 大于 0
func (j launchJob) state() (loaded bool, pid int) {
	out, err := exec.Command("launchctl", "print", j.target()).Output()
	if err != nil {
		return false, 0
	}
	if m := launchPidRe.FindSubmatch(out); m != nil {
		pid, _ = strconv.Atoi(string(m[1]))
	}
	return true, pid
}

// 注销任务，等它真正消失（launchd 会先结束它的进程，进程不肯退出时最多等 20 秒再强制结束）
func (j launchJob) remove() error {
	for end := time.Now().Add(25 * time.Second); ; time.Sleep(100 * time.Millisecond) {
		if loaded, _ := j.state(); !loaded {
			return nil
		}
		if time.Now().After(end) {
			return fmt.Errorf("旧的任务 %s 没有注销掉", j.label)
		}
		_ = exec.Command("launchctl", "bootout", j.target()).Run()
	}
}

func (j launchJob) disabled() bool {
	out, _ := exec.Command("launchctl", "print-disabled", j.domain()).Output()
	return regexp.MustCompile(`"` + regexp.QuoteMeta(j.label) + `" => (disabled|true)`).Match(out)
}

// 登记任务（同名的旧任务先注销）
func (j launchJob) register() error {
	if err := j.remove(); err != nil {
		return err
	}
	var msg string
	for i := 0; i < 5; i++ {
		if i > 0 {
			if j.disabled() { // 被 launchctl disable 停用过的任务登记不上：安装就是要启用它
				_ = exec.Command("launchctl", "enable", j.target()).Run()
			}
			time.Sleep(500 * time.Millisecond)
		}
		out, err := exec.Command("launchctl", "bootstrap", j.domain(), j.plist).CombinedOutput()
		if loaded, _ := j.state(); loaded {
			return nil
		}
		if msg = strings.TrimSpace(string(out)); msg == "" && err != nil {
			msg = err.Error()
		}
	}
	return fmt.Errorf("launchd 没有接受任务 %s：%s", j.label, msg)
}
