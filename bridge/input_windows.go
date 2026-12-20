//go:build windows

package main

// Windows：SendInput / SetCursorPos，不需要额外授权。坐标由系统按本进程的 DPI 设置换算，插件按页面实际收到的位置校正。

import (
	"errors"
	"fmt"
	"strings"
	"syscall"
	"unicode/utf16"
	"unsafe"
)

var (
	winUser32   = syscall.NewLazyDLL("user32.dll")
	winKernel32 = syscall.NewLazyDLL("kernel32.dll")

	procSendInput           = winUser32.NewProc("SendInput")
	procSetCursorPos        = winUser32.NewProc("SetCursorPos")
	procGetCursorPos        = winUser32.NewProc("GetCursorPos")
	procGetForegroundWindow = winUser32.NewProc("GetForegroundWindow")
	procGetWindowThreadPID  = winUser32.NewProc("GetWindowThreadProcessId")
	procVkKeyScanW          = winUser32.NewProc("VkKeyScanW")
	procMapVirtualKeyW      = winUser32.NewProc("MapVirtualKeyW")
	procOpenProcess         = winKernel32.NewProc("OpenProcess")
	procCloseHandle         = winKernel32.NewProc("CloseHandle")
	procQueryFullImageName  = winKernel32.NewProc("QueryFullProcessImageNameW")
)

const (
	winInputMouse    = 0
	winInputKeyboard = 1

	winMouseLeftDown   = 0x0002
	winMouseLeftUp     = 0x0004
	winMouseRightDown  = 0x0008
	winMouseRightUp    = 0x0010
	winMouseMiddleDown = 0x0020
	winMouseMiddleUp   = 0x0040
	winMouseWheel      = 0x0800
	winMouseHWheel     = 0x1000

	winKeyExtended = 0x0001
	winKeyUp       = 0x0002
	winKeyUnicode  = 0x0004
)

// INPUT 结构（amd64：共 40 字节）
type winMouseInput struct {
	Type      uint32
	_         uint32
	Dx, Dy    int32
	MouseData uint32
	Flags     uint32
	Time      uint32
	_         uint32
	Extra     uintptr
}

type winKeyInput struct {
	Type  uint32
	_     uint32
	Vk    uint16
	Scan  uint16
	Flags uint32
	Time  uint32
	_     uint32
	Extra uintptr
	_     [8]byte
}

// 大小不对时编译不过
var _ [40 - unsafe.Sizeof(winMouseInput{})]byte
var _ [unsafe.Sizeof(winMouseInput{}) - 40]byte
var _ [40 - unsafe.Sizeof(winKeyInput{})]byte
var _ [unsafe.Sizeof(winKeyInput{}) - 40]byte

type winInput struct{}

func newOSInput() inputDriver { return winInput{} }

func (winInput) name() string  { return "windows" }
func (winInput) trusted() bool { return true }
func (winInput) promptTrust()  {}

func (winInput) cursor() (float64, float64, error) {
	var p struct{ X, Y int32 }
	r, _, err := procGetCursorPos.Call(uintptr(unsafe.Pointer(&p)))
	if r == 0 {
		return 0, 0, err
	}
	return float64(p.X), float64(p.Y), nil
}

func (winInput) move(x, y, _, _ float64, _ string) error {
	r, _, err := procSetCursorPos.Call(uintptr(int32(x)), uintptr(int32(y)))
	if r == 0 {
		return err
	}
	return nil
}

func winSendMouse(flags, data uint32) error {
	in := winMouseInput{Type: winInputMouse, Flags: flags, MouseData: data}
	if r, _, err := procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in)); r != 1 {
		return fmt.Errorf("SendInput 失败：%v", err)
	}
	return nil
}

func (winInput) button(name string, down bool, _ int, _, _ float64) error {
	flags := uint32(winMouseLeftUp)
	switch {
	case name == "right" && down:
		flags = winMouseRightDown
	case name == "right":
		flags = winMouseRightUp
	case name == "middle" && down:
		flags = winMouseMiddleDown
	case name == "middle":
		flags = winMouseMiddleUp
	case down:
		flags = winMouseLeftDown
	}
	return winSendMouse(flags, 0)
}

// 当前键盘布局下这个字符对应的虚拟键：vk、是否要 Shift；打不出来（中文等）时 ok=false
func winVkFor(ch uint16) (vk uint16, shift, ok bool) {
	r, _, _ := procVkKeyScanW.Call(uintptr(ch))
	v := int16(r)
	if v == -1 {
		return 0, false, false
	}
	state := uint8(uint16(v) >> 8)
	if state&6 != 0 { // 要 Ctrl / Alt（AltGr）：不按键，直接发字符
		return 0, false, false
	}
	return uint16(v) & 0xff, state&1 != 0, true
}

func (winInput) shiftFor(text string) bool {
	u := utf16.Encode([]rune(text))
	if len(u) != 1 {
		return false
	}
	_, shift, ok := winVkFor(u[0])
	return ok && shift
}

var winNamedKeys = map[string]uint16{
	"enter": 0x0D, "return": 0x0D, "tab": 0x09, " ": 0x20, "space": 0x20, "backspace": 0x08, "escape": 0x1B, "esc": 0x1B,
	"delete": 0x2E, "home": 0x24, "end": 0x23, "pageup": 0x21, "pagedown": 0x22,
	"arrowleft": 0x25, "arrowup": 0x26, "arrowright": 0x27, "arrowdown": 0x28,
	"f1": 0x70, "f2": 0x71, "f3": 0x72, "f4": 0x73, "f5": 0x74, "f6": 0x75, "f7": 0x76, "f8": 0x77, "f9": 0x78, "f10": 0x79, "f11": 0x7A, "f12": 0x7B,
}

var winExtended = map[uint16]bool{0x2E: true, 0x24: true, 0x23: true, 0x21: true, 0x22: true, 0x25: true, 0x26: true, 0x27: true, 0x28: true, 0x5B: true}

var winModifiers = map[string]uint16{"Shift": 0x10, "Control": 0x11, "Alt": 0x12, "Meta": 0x5B}

func winSendVk(vk uint16, down bool) error {
	scan, _, _ := procMapVirtualKeyW.Call(uintptr(vk), 0)
	in := winKeyInput{Type: winInputKeyboard, Vk: vk, Scan: uint16(scan)}
	if winExtended[vk] {
		in.Flags |= winKeyExtended
	}
	if !down {
		in.Flags |= winKeyUp
	}
	if r, _, err := procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in)); r != 1 {
		return fmt.Errorf("SendInput 失败：%v", err)
	}
	return nil
}

func winSendUnit(u uint16, down bool) error {
	in := winKeyInput{Type: winInputKeyboard, Scan: u, Flags: winKeyUnicode}
	if !down {
		in.Flags |= winKeyUp
	}
	if r, _, err := procSendInput.Call(1, uintptr(unsafe.Pointer(&in)), unsafe.Sizeof(in)); r != 1 {
		return fmt.Errorf("SendInput 失败：%v", err)
	}
	return nil
}

func (winInput) keyEvent(k inputKey, down bool, _ []string) error {
	name := k.Key
	if k.Text != "" {
		name = k.Text
	}
	if vk, ok := winNamedKeys[strings.ToLower(name)]; ok {
		return winSendVk(vk, down)
	}
	u := utf16.Encode([]rune(name))
	if len(u) == 1 {
		if vk, _, ok := winVkFor(u[0]); ok {
			return winSendVk(vk, down)
		}
	}
	if k.Text == "" {
		return errors.New("不支持的按键：" + name)
	}
	for _, c := range u {
		if err := winSendUnit(c, down); err != nil {
			return err
		}
	}
	return nil
}

func (winInput) modifier(name string, down bool, _ []string) error {
	vk, ok := winModifiers[name]
	if !ok {
		return errors.New("不支持的修饰键：" + name)
	}
	return winSendVk(vk, down)
}

// 直接发字符（VK_PACKET），不经过输入法，也不占用剪贴板
func (winInput) insertText(text string) error {
	for _, c := range utf16.Encode([]rune(text)) {
		if err := winSendUnit(c, true); err != nil {
			return err
		}
		if err := winSendUnit(c, false); err != nil {
			return err
		}
	}
	return nil
}

func (winInput) wheel(_, _, dx, dy float64) error {
	if dy != 0 {
		if err := winSendMouse(winMouseWheel, uint32(int32(-dy))); err != nil { // 系统的正方向是向上
			return err
		}
	}
	if dx != 0 {
		return winSendMouse(winMouseHWheel, uint32(int32(dx)))
	}
	return nil
}

// 前台窗口所属程序的路径
func (winInput) frontApp() (string, error) {
	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		return "", nil
	}
	var pid uint32
	procGetWindowThreadPID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	const queryLimited = 0x1000
	h, _, err := procOpenProcess.Call(queryLimited, 0, uintptr(pid))
	if h == 0 {
		return "", err
	}
	defer procCloseHandle.Call(h)
	buf := make([]uint16, 4096)
	size := uint32(len(buf))
	r, _, err := procQueryFullImageName.Call(h, 0, uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)))
	if r == 0 {
		return "", err
	}
	return syscall.UTF16ToString(buf[:size]), nil
}
