//go:build darwin && cgo

package main

// macOS：CGEvent 发到系统事件流。需要在「隐私与安全性 → 辅助功能」里授权，否则事件会被系统丢弃。

/*
#cgo LDFLAGS: -framework CoreGraphics -framework ApplicationServices -framework CoreFoundation
#include <stdlib.h>
#include <libproc.h>
#include <CoreGraphics/CoreGraphics.h>
#include <ApplicationServices/ApplicationServices.h>

static void bbCursor(double *x, double *y) {
	CGEventRef e = CGEventCreate(NULL);
	CGPoint p = CGEventGetLocation(e);
	CFRelease(e);
	*x = p.x;
	*y = p.y;
}

static int bbMove(double x, double y, int dx, int dy, int held) {
	CGEventType type = held == 1 ? kCGEventLeftMouseDragged : held == 2 ? kCGEventRightMouseDragged : held == 3 ? kCGEventOtherMouseDragged : kCGEventMouseMoved;
	CGMouseButton btn = held == 2 ? kCGMouseButtonRight : held == 3 ? kCGMouseButtonCenter : kCGMouseButtonLeft;
	CGEventRef e = CGEventCreateMouseEvent(NULL, type, CGPointMake(x, y), btn);
	if (!e) return -1;
	CGEventSetIntegerValueField(e, kCGMouseEventDeltaX, dx);
	CGEventSetIntegerValueField(e, kCGMouseEventDeltaY, dy);
	CGEventPost(kCGHIDEventTap, e);
	CFRelease(e);
	return 0;
}

static int bbButton(int which, int down, int clicks, double x, double y) {
	CGEventType type;
	CGMouseButton btn;
	if (which == 2) { type = down ? kCGEventRightMouseDown : kCGEventRightMouseUp; btn = kCGMouseButtonRight; }
	else if (which == 3) { type = down ? kCGEventOtherMouseDown : kCGEventOtherMouseUp; btn = kCGMouseButtonCenter; }
	else { type = down ? kCGEventLeftMouseDown : kCGEventLeftMouseUp; btn = kCGMouseButtonLeft; }
	CGEventRef e = CGEventCreateMouseEvent(NULL, type, CGPointMake(x, y), btn);
	if (!e) return -1;
	CGEventSetIntegerValueField(e, kCGMouseEventClickState, clicks);
	CGEventPost(kCGHIDEventTap, e);
	CFRelease(e);
	return 0;
}

static int bbKey(int code, int down, unsigned long long flags, const UniChar *text, int len) {
	CGEventRef e = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)code, down != 0);
	if (!e) return -1;
	CGEventSetFlags(e, (CGEventFlags)flags);
	if (len > 0) CGEventKeyboardSetUnicodeString(e, len, text);
	CGEventPost(kCGHIDEventTap, e);
	CFRelease(e);
	return 0;
}

static int bbWheel(int dy, int dx) {
	CGEventRef e = CGEventCreateScrollWheelEvent2(NULL, kCGScrollEventUnitPixel, 2, dy, dx, 0);
	if (!e) return -1;
	CGEventPost(kCGHIDEventTap, e);
	CFRelease(e);
	return 0;
}

// 有键盘焦点的程序：Spotlight 这类浮层、没有窗口的程序也算得对
static pid_t bbFocusedPid(void) {
	AXUIElementRef sys = AXUIElementCreateSystemWide();
	if (!sys) return 0;
	AXUIElementSetMessagingTimeout(sys, 0.25);
	AXUIElementRef app = NULL;
	pid_t pid = 0;
	if (AXUIElementCopyAttributeValue(sys, kAXFocusedApplicationAttribute, (CFTypeRef *)&app) == kAXErrorSuccess && app) {
		AXUIElementGetPid(app, &pid);
		CFRelease(app);
	}
	CFRelease(sys);
	return pid;
}

// 前台程序的路径。还没有授权时取不到键盘焦点，退回最上层普通窗口（只取进程号，不需要屏幕录制权限）
static int bbFrontPath(char *buf, int size) {
	pid_t focused = bbFocusedPid();
	if (focused > 0 && proc_pidpath(focused, buf, size) > 0) return 0;
	CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
	if (!list) return -1;
	int found = -1;
	for (CFIndex i = 0; i < CFArrayGetCount(list) && found < 0; i++) {
		CFDictionaryRef w = (CFDictionaryRef)CFArrayGetValueAtIndex(list, i);
		int layer = -1, pid = 0;
		CFNumberRef n = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowLayer);
		if (n) CFNumberGetValue(n, kCFNumberIntType, &layer);
		if (layer != 0) continue;
		n = (CFNumberRef)CFDictionaryGetValue(w, kCGWindowOwnerPID);
		if (n) CFNumberGetValue(n, kCFNumberIntType, &pid);
		if (pid > 0 && proc_pidpath(pid, buf, size) > 0) found = 0;
	}
	CFRelease(list);
	return found;
}

static int bbTrusted(void) { return AXIsProcessTrusted() ? 1 : 0; }

// 弹出系统的授权提示（只有用户本人能在系统设置里打开）
static void bbPromptTrust(void) {
	const void *keys[] = { kAXTrustedCheckOptionPrompt };
	const void *vals[] = { kCFBooleanTrue };
	CFDictionaryRef d = CFDictionaryCreate(NULL, keys, vals, 1, &kCFCopyStringDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	AXIsProcessTrustedWithOptions(d);
	CFRelease(d);
}
*/
import "C"

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
	"unicode/utf16"
	"unsafe"
)

type macInput struct{}

func newOSInput() inputDriver { return macInput{} }

func (macInput) name() string { return "macos" }

func (macInput) trusted() bool { return C.bbTrusted() != 0 }

func (macInput) promptTrust() {
	C.bbPromptTrust()
	_ = exec.Command("open", "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility").Start()
}

func (macInput) cursor() (float64, float64, error) {
	var x, y C.double
	C.bbCursor(&x, &y)
	return float64(x), float64(y), nil
}

func macButton(name string) C.int {
	switch name {
	case "right":
		return 2
	case "middle":
		return 3
	}
	return 1
}

func (macInput) move(x, y, dx, dy float64, held string) error {
	h := C.int(0)
	if held != "" {
		h = macButton(held)
	}
	if C.bbMove(C.double(x), C.double(y), C.int(dx), C.int(dy), h) != 0 {
		return errors.New("创建鼠标事件失败")
	}
	return nil
}

func (macInput) button(name string, down bool, clicks int, x, y float64) error {
	d := C.int(0)
	if down {
		d = 1
	}
	if C.bbButton(macButton(name), d, C.int(clicks), C.double(x), C.double(y)) != 0 {
		return errors.New("创建鼠标事件失败")
	}
	return nil
}

func (macInput) shiftFor(text string) bool { return asciiNeedsShift(text) }

const (
	macFlagShift   = 1 << 17
	macFlagControl = 1 << 18
	macFlagAlt     = 1 << 19
	macFlagCommand = 1 << 20
)

var macModifiers = map[string]struct {
	code int
	flag uint64
}{
	"Shift": {56, macFlagShift}, "Control": {59, macFlagControl}, "Alt": {58, macFlagAlt}, "Meta": {55, macFlagCommand},
}

func macFlags(mods []string) uint64 {
	var f uint64
	for _, m := range mods {
		f |= macModifiers[m].flag
	}
	return f
}

// 物理按键位置（美式键盘）。其它布局下打字靠 CGEventKeyboardSetUnicodeString 保证文字正确
var macCodes = map[string]int{
	"a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
	"y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
	"]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44,
	"n": 45, "m": 46, ".": 47, "`": 50,
	"enter": 36, "return": 36, "tab": 48, " ": 49, "space": 49, "backspace": 51, "escape": 53, "esc": 53, "delete": 117,
	"home": 115, "end": 119, "pageup": 116, "pagedown": 121, "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126,
	"f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
}

// 按 Shift 打出的符号对应哪个键
var macShifted = map[string]string{
	"~": "`", "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
	"_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/",
}

func macCode(k inputKey) (int, error) {
	name := k.Key
	if k.Text != "" {
		name = k.Text
	}
	if b, ok := macShifted[name]; ok {
		name = b
	}
	if code, ok := macCodes[strings.ToLower(name)]; ok {
		return code, nil
	}
	return 0, fmt.Errorf("不支持的按键：%s", name)
}

func (macInput) keyEvent(k inputKey, down bool, mods []string) error {
	code, err := macCode(k)
	if err != nil {
		return err
	}
	d := C.int(0)
	if down {
		d = 1
	}
	var text []uint16
	if k.Text != "" {
		text = utf16.Encode([]rune(k.Text))
	}
	var ptr *C.UniChar
	if len(text) > 0 {
		ptr = (*C.UniChar)(unsafe.Pointer(&text[0]))
	}
	if C.bbKey(C.int(code), d, C.ulonglong(macFlags(mods)), ptr, C.int(len(text))) != 0 {
		return errors.New("创建键盘事件失败")
	}
	return nil
}

func (macInput) modifier(name string, down bool, mods []string) error {
	m, ok := macModifiers[name]
	if !ok {
		return fmt.Errorf("不支持的修饰键：%s", name)
	}
	d := C.int(0)
	if down {
		d = 1
	}
	if C.bbKey(C.int(m.code), d, C.ulonglong(macFlags(mods)), nil, 0) != 0 {
		return errors.New("创建键盘事件失败")
	}
	return nil
}

func pbEnv() []string { return append(os.Environ(), "LC_CTYPE=UTF-8", "LANG=en_US.UTF-8") }

// 中文等没有对应按键的文字：像人一样粘贴（输入法也拦不住）。用完把剪贴板原来的文本放回去；图片等非文本内容放不回去
func (m macInput) insertText(text string) error {
	read := exec.Command("pbpaste")
	read.Env = pbEnv()
	saved, readErr := read.Output()
	write := func(b []byte) error {
		c := exec.Command("pbcopy")
		c.Env = pbEnv()
		c.Stdin = bytes.NewReader(b)
		return c.Run()
	}
	if err := write([]byte(text)); err != nil {
		return err
	}
	cmd := []string{"Meta"}
	if err := m.modifier("Meta", true, cmd); err != nil {
		return err
	}
	time.Sleep(15 * time.Millisecond)
	err := m.keyEvent(inputKey{Key: "v"}, true, cmd)
	time.Sleep(40 * time.Millisecond)
	if e := m.keyEvent(inputKey{Key: "v"}, false, cmd); err == nil {
		err = e
	}
	if e := m.modifier("Meta", false, nil); err == nil {
		err = e
	}
	time.Sleep(150 * time.Millisecond) // 等页面读完剪贴板
	if readErr == nil {
		_ = write(saved)
	}
	return err
}

func (macInput) wheel(_, _, dx, dy float64) error {
	if C.bbWheel(C.int(-dy), C.int(-dx)) != 0 { // 系统的正方向是向上
		return errors.New("创建滚轮事件失败")
	}
	return nil
}

func (macInput) frontApp() (string, error) {
	buf := make([]byte, 4096)
	if C.bbFrontPath((*C.char)(unsafe.Pointer(&buf[0])), C.int(len(buf))) != 0 {
		return "", nil
	}
	return C.GoString((*C.char)(unsafe.Pointer(&buf[0]))), nil
}
