//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	processQueryLimited   = 0x1000
	processTerminate      = 0x0001
	processSynchronize    = 0x00100000
	processCommandLineCls = 60 // ProcessCommandLineInformation（Windows 8.1 起）
	wmClose               = 0x0010
	wmQueryEndSession     = 0x0011
	wmEndSession          = 0x0016
	endSessionCloseApp    = 0x1
	smtoAbortIfHung       = 0x0002
)

var (
	winNtdll                = syscall.NewLazyDLL("ntdll.dll")
	procNtQueryInfoProcess  = winNtdll.NewProc("NtQueryInformationProcess")
	procEnumWindows         = winUser32.NewProc("EnumWindows")
	procIsWindowVisible     = winUser32.NewProc("IsWindowVisible")
	procGetClassNameW       = winUser32.NewProc("GetClassNameW")
	procPostMessageW        = winUser32.NewProc("PostMessageW")
	procSendMessageTimeoutW = winUser32.NewProc("SendMessageTimeoutW")
	procMessageBoxW         = winUser32.NewProc("MessageBoxW")
	procSHGetKnownFolder    = syscall.NewLazyDLL("shell32.dll").NewProc("SHGetKnownFolderPath")
	procCoTaskMemFree       = syscall.NewLazyDLL("ole32.dll").NewProc("CoTaskMemFree")
	enumWindowsCallback     uintptr
	enumPID                 uint32
	enumFound               []uintptr
)

type unicodeString struct {
	Length, MaximumLength uint16
	Buffer                *uint16
}

// 进程的父进程号、程序路径和启动参数（不含程序自己）
func procInfo(pid int) (ppid int, exe string, argv []string, ok bool) {
	snap, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return 0, "", nil, false
	}
	defer syscall.CloseHandle(snap)
	var e syscall.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	for err = syscall.Process32First(snap, &e); err == nil; err = syscall.Process32Next(snap, &e) {
		if int(e.ProcessID) == pid {
			ppid, exe, ok = int(e.ParentProcessID), syscall.UTF16ToString(e.ExeFile[:]), true
			break
		}
	}
	if !ok {
		return 0, "", nil, false
	}
	h, err := syscall.OpenProcess(processQueryLimited, false, uint32(pid))
	if err != nil {
		return ppid, exe, nil, true
	}
	defer syscall.CloseHandle(h)
	path := make([]uint16, 4096)
	n := uint32(len(path))
	if r, _, _ := procQueryFullImageName.Call(uintptr(h), 0, uintptr(unsafe.Pointer(&path[0])), uintptr(unsafe.Pointer(&n))); r != 0 {
		exe = syscall.UTF16ToString(path[:n])
	}
	return ppid, exe, commandLine(h), true
}

// 运行着这个程序的所有进程（先按文件名筛，完整路径由调用者核对）
func pidsOf(exe string) []int {
	snap, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer syscall.CloseHandle(snap)
	var out []int
	var e syscall.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	for err = syscall.Process32First(snap, &e); err == nil; err = syscall.Process32Next(snap, &e) {
		if strings.EqualFold(syscall.UTF16ToString(e.ExeFile[:]), filepath.Base(exe)) {
			out = append(out, int(e.ProcessID))
		}
	}
	return out
}

// 桌面可能被移到别处（例如 OneDrive）：问系统
func desktopDir() string {
	id := syscall.GUID{Data1: 0xB4BFCC3A, Data2: 0xDB2C, Data3: 0x424C, Data4: [8]byte{0xB0, 0x29, 0x7F, 0xE9, 0x9A, 0x87, 0xC6, 0x41}}
	var p *uint16
	r, _, _ := procSHGetKnownFolder.Call(uintptr(unsafe.Pointer(&id)), 0, 0, uintptr(unsafe.Pointer(&p)))
	if p != nil {
		defer procCoTaskMemFree.Call(uintptr(unsafe.Pointer(p)))
	}
	if r == 0 && p != nil {
		return utf16PtrToString(p)
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Desktop")
}

func hideWindow(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true} }

func messageBox(title, text string, flags uintptr) uintptr {
	t, _ := syscall.UTF16PtrFromString(title)
	m, _ := syscall.UTF16PtrFromString(text)
	const front = 0x10000 | 0x40000 // MB_SETFOREGROUND | MB_TOPMOST
	r, _, _ := procMessageBoxW.Call(0, uintptr(unsafe.Pointer(m)), uintptr(unsafe.Pointer(t)), flags|front)
	return r
}

func askUser(t shortcutText) bool { return messageBox(t.Name, t.Ask, 0x1|0x30) == 1 } // 确定 / 取消

func tellUser(title, msg string) { messageBox(title, msg, 0x10) }

func commandLine(h syscall.Handle) []string {
	if procNtQueryInfoProcess.Find() != nil {
		return nil
	}
	buf := make([]uintptr, 70000/unsafe.Sizeof(uintptr(0))) // 命令行最长 32767 个字符；按指针对齐
	var got uint32
	st, _, _ := procNtQueryInfoProcess.Call(uintptr(h), processCommandLineCls, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf))*unsafe.Sizeof(uintptr(0)), uintptr(unsafe.Pointer(&got)))
	if st != 0 {
		return nil
	}
	us := (*unicodeString)(unsafe.Pointer(&buf[0]))
	if us.Buffer == nil || us.Length == 0 {
		return nil
	}
	line := append([]uint16{}, unsafe.Slice(us.Buffer, us.Length/2)...)
	line = append(line, 0)
	var argc int32
	args, err := syscall.CommandLineToArgv(&line[0], &argc)
	if err != nil || argc < 2 {
		return nil
	}
	defer syscall.LocalFree(syscall.Handle(uintptr(unsafe.Pointer(args))))
	var out []string
	for _, p := range unsafe.Slice((**uint16)(unsafe.Pointer(args)), argc)[1:] {
		out = append(out, utf16PtrToString(p))
	}
	return out
}

func utf16PtrToString(p *uint16) string {
	var s []uint16
	for q := unsafe.Pointer(p); *(*uint16)(q) != 0; q = unsafe.Add(q, 2) {
		s = append(s, *(*uint16)(q))
	}
	return syscall.UTF16ToString(s)
}

func pidAlive(pid int) bool {
	h, err := syscall.OpenProcess(processSynchronize, false, uint32(pid))
	if err != nil {
		return err == syscall.ERROR_ACCESS_DENIED
	}
	defer syscall.CloseHandle(h)
	ev, err := syscall.WaitForSingleObject(h, 0)
	return err == nil && ev == syscall.WAIT_TIMEOUT
}

// 浏览器的可见主窗口
func browserWindows(pid int) []uintptr {
	if enumWindowsCallback == 0 {
		enumWindowsCallback = syscall.NewCallback(func(hwnd, _ uintptr) uintptr {
			var owner uint32
			procGetWindowThreadPID.Call(hwnd, uintptr(unsafe.Pointer(&owner)))
			if owner != enumPID {
				return 1
			}
			if v, _, _ := procIsWindowVisible.Call(hwnd); v == 0 {
				return 1
			}
			var cls [64]uint16
			procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&cls[0])), uintptr(len(cls)))
			if syscall.UTF16ToString(cls[:]) == "Chrome_WidgetWin_1" {
				enumFound = append(enumFound, hwnd)
			}
			return 1
		})
	}
	enumPID, enumFound = uint32(pid), nil
	procEnumWindows.Call(enumWindowsCallback, 0)
	return enumFound
}

// 先用「系统要关机」的消息（系统更新程序关闭应用用的也是它）：浏览器会一次保存全部窗口再退出。
// 不行再逐个关窗口。窗口都关了、只剩后台进程时（Edge 的「启动增强」、Chrome 的后台应用）才结束进程，否则新参数不会生效
func quitBrowser(pid int, wait time.Duration) error {
	if w := browserWindows(pid); len(w) > 0 {
		var res uintptr
		procSendMessageTimeoutW.Call(w[0], wmQueryEndSession, 0, endSessionCloseApp, smtoAbortIfHung, 5000, uintptr(unsafe.Pointer(&res)))
		procSendMessageTimeoutW.Call(w[0], wmEndSession, 1, endSessionCloseApp, smtoAbortIfHung, 5000, uintptr(unsafe.Pointer(&res)))
		if waitExit(pid, 5*time.Second) {
			return nil
		}
		for _, h := range browserWindows(pid) {
			procPostMessageW.Call(h, wmClose, 0, 0)
		}
	}
	for end := time.Now().Add(wait); time.Now().Before(end); time.Sleep(300 * time.Millisecond) {
		if !pidAlive(pid) {
			return nil
		}
		if len(browserWindows(pid)) > 0 {
			continue
		}
		if waitExit(pid, 3*time.Second) {
			return nil
		}
		if len(browserWindows(pid)) > 0 {
			continue
		}
		h, err := syscall.OpenProcess(processTerminate|processSynchronize, false, uint32(pid))
		if err != nil {
			return err
		}
		err = syscall.TerminateProcess(h, 0)
		syscall.CloseHandle(h)
		if err != nil {
			return err
		}
		waitExit(pid, 5*time.Second)
		return nil
	}
	return errStillRunning
}
