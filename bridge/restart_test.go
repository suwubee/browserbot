package main

import (
	"os"
	"reflect"
	"testing"
)

func TestRelaunchArgs(t *testing.T) {
	tail := []string{silentFlag, "--restore-last-session"}
	cases := []struct{ in, want []string }{
		{nil, nil},
		{[]string{"--user-data-dir=/a b/c", "--proxy-server=x:1", "https://example.com"}, []string{"--user-data-dir=/a b/c", "--proxy-server=x:1"}},
		{[]string{"--remote-debugging-pipe", "--no-startup-window", "--win-session-start", silentFlag}, nil},
		{[]string{"--profile-directory=Profile 2", "--flag-switches-begin", "--enable-features=X", "--flag-switches-end", "--lang=de"}, []string{"--profile-directory=Profile 2", "--lang=de"}},
		{[]string{"--lang=de", "--single-argument", "https://a.com/?x=--y"}, []string{"--lang=de"}},
	}
	for _, c := range cases {
		if got := relaunchArgs(c.in); !reflect.DeepEqual(got, append(append([]string{}, c.want...), tail...)) {
			t.Errorf("%q → %q", c.in, got)
		}
	}
}

func TestLaunchCfg(t *testing.T) {
	var none *hostBrowser
	if none.launchCfg() != nil || none.info() != nil {
		t.Error("没有浏览器时应为空")
	}
	b := &hostBrowser{Path: "/x/msedge", Args: []string{"--profile-directory=P", "--proxy-server=u:p@h", silentFlag}}
	if got := b.launchCfg(); got.Path != "/x/msedge" || !reflect.DeepEqual(got.Args, []string{"--profile-directory=P", silentFlag}) {
		t.Errorf("%+v", got)
	}
	if _, has := b.info()["args"]; has {
		t.Error("不应把完整参数告诉插件")
	}
}

func TestProcInfoSelf(t *testing.T) {
	if _, exe, _, ok := procInfo(os.Getpid()); !ok || exe == "" {
		t.Errorf("取不到自己的进程信息：%q %v", exe, ok)
	}
}
