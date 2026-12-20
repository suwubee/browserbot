//go:build !windows && !linux && !(darwin && cgo)

package main

// 其它系统不支持系统级输入；macOS 版需要 cgo 编译（tools/build-bridge.mjs 用 clang）。
func newOSInput() inputDriver { return nil }
