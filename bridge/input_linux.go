//go:build linux

package main

import "os"

// Linux：经 X11 的 XTEST 扩展发事件（x11input.go）。没有 DISPLAY（纯 Wayland、没有图形界面）时不支持。
func newOSInput() inputDriver {
	display := os.Getenv("DISPLAY")
	if display == "" {
		return nil
	}
	return newX11Input(display, os.Getenv("XAUTHORITY"))
}
