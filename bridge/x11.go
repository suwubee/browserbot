package main

// 最小的 X11 客户端（只用标准库，不依赖 libX11）：连接、XTEST 发输入、查指针、查前台窗口、读写键盘映射。
// 只有 Linux 的系统级输入用它（input_linux.go）；不带系统限定是为了能在任何系统上跑协议测试（x11_test.go）。

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

var le = binary.LittleEndian

const (
	x11KeyPress      = 2
	x11KeyRelease    = 3
	x11ButtonPress   = 4
	x11ButtonRelease = 5
	x11Motion        = 6

	x11AtomWMClass = 67

	x11Timeout = 3 * time.Second
)

type x11Conn struct {
	c      net.Conn
	seq    uint16
	root   uint32
	width  int
	height int
	minKC  byte
	maxKC  byte
	xtest  byte // XTEST 扩展的主操作码
	atoms  map[string]uint32
}

func pad4(n int) int { return (n + 3) &^ 3 }

// DISPLAY → 网络地址。":0"、"unix:0" 是本机套接字，"host:0" 是 TCP 6000+n
func x11Address(display string) (network, addr, number string, err error) {
	i := strings.LastIndex(display, ":")
	if i < 0 {
		return "", "", "", fmt.Errorf("DISPLAY 格式不对：%q", display)
	}
	host, rest := display[:i], display[i+1:]
	if j := strings.Index(rest, "."); j >= 0 {
		rest = rest[:j]
	}
	n, e := strconv.Atoi(rest)
	if e != nil || n < 0 {
		return "", "", "", fmt.Errorf("DISPLAY 格式不对：%q", display)
	}
	if host == "" || host == "unix" {
		return "unix", "/tmp/.X11-unix/X" + rest, rest, nil
	}
	return "tcp", net.JoinHostPort(host, strconv.Itoa(6000+n)), rest, nil
}

// 从 Xauthority 文件里找这个显示的 MIT-MAGIC-COOKIE-1；找不到返回 nil（服务器可能不要求认证）
func x11Cookie(path, number string) []byte {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	host, _ := os.Hostname()
	var fallback []byte
	for len(data) >= 2 {
		family := binary.BigEndian.Uint16(data)
		data = data[2:]
		var f [4][]byte // 地址、显示号、认证名、认证数据
		for i := range f {
			if len(data) < 2 {
				return fallback
			}
			n := int(binary.BigEndian.Uint16(data))
			if len(data) < 2+n {
				return fallback
			}
			f[i], data = data[2:2+n], data[2+n:]
		}
		if string(f[2]) != "MIT-MAGIC-COOKIE-1" || (len(f[1]) > 0 && string(f[1]) != number) {
			continue
		}
		if family == 65535 || string(f[0]) == host { // FamilyWild，或本机
			return f[3]
		}
		if fallback == nil {
			fallback = f[3]
		}
	}
	return fallback
}

func x11Dial(display, xauthority string) (*x11Conn, error) {
	network, addr, number, err := x11Address(display)
	if err != nil {
		return nil, err
	}
	c, err := net.DialTimeout(network, addr, x11Timeout)
	if err != nil && network == "unix" {
		c, err = net.DialTimeout("unix", "@"+addr, x11Timeout) // 抽象套接字
	}
	if err != nil {
		return nil, err
	}
	if xauthority == "" {
		if home, e := os.UserHomeDir(); e == nil {
			xauthority = filepath.Join(home, ".Xauthority")
		}
	}
	x, err := x11Handshake(c, x11Cookie(xauthority, number))
	if err != nil {
		c.Close()
		return nil, err
	}
	return x, nil
}

func x11Handshake(c net.Conn, cookie []byte) (*x11Conn, error) {
	_ = c.SetDeadline(time.Now().Add(x11Timeout))
	name := ""
	if len(cookie) > 0 {
		name = "MIT-MAGIC-COOKIE-1"
	}
	req := make([]byte, 12+pad4(len(name))+pad4(len(cookie)))
	req[0] = 'l' // 小端
	le.PutUint16(req[2:], 11)
	le.PutUint16(req[6:], uint16(len(name)))
	le.PutUint16(req[8:], uint16(len(cookie)))
	copy(req[12:], name)
	copy(req[12+pad4(len(name)):], cookie)
	if _, err := c.Write(req); err != nil {
		return nil, err
	}
	head := make([]byte, 8)
	if _, err := io.ReadFull(c, head); err != nil {
		return nil, err
	}
	body := make([]byte, int(le.Uint16(head[6:]))*4)
	if _, err := io.ReadFull(c, body); err != nil {
		return nil, err
	}
	if head[0] != 1 {
		reason := body
		if int(head[1]) <= len(body) {
			reason = body[:head[1]]
		}
		return nil, fmt.Errorf("X 服务器拒绝连接：%s", strings.TrimSpace(string(reason)))
	}
	if len(body) < 32 {
		return nil, errors.New("X 服务器的应答太短")
	}
	vendorLen, formats := int(le.Uint16(body[16:])), int(body[21])
	screen := 32 + pad4(vendorLen) + 8*formats
	if body[20] == 0 || len(body) < screen+24 {
		return nil, errors.New("X 服务器没有屏幕")
	}
	return &x11Conn{
		c: c, minKC: body[26], maxKC: body[27], atoms: map[string]uint32{},
		root: le.Uint32(body[screen:]), width: int(le.Uint16(body[screen+20:])), height: int(le.Uint16(body[screen+22:])),
	}, nil
}

func (x *x11Conn) close() { _ = x.c.Close() }

// 发一个请求（长度必须是 4 的倍数；第 2、3 字节的长度字段在这里填）
func (x *x11Conn) send(req []byte) error {
	le.PutUint16(req[2:], uint16(len(req)/4))
	x.seq++
	_ = x.c.SetDeadline(time.Now().Add(x11Timeout))
	_, err := x.c.Write(req)
	return err
}

type x11Error struct {
	code, major, minor byte
}

func (e x11Error) Error() string {
	return fmt.Sprintf("X 服务器返回错误 %d（请求 %d.%d）", e.code, e.major, e.minor)
}

// 发一个有应答的请求并等它的应答。之前没有应答的请求如果出了错，错误包排在前面：读完应答后返回那个错误
func (x *x11Conn) roundTrip(req []byte) ([]byte, error) {
	if err := x.send(req); err != nil {
		return nil, err
	}
	var earlier error
	for {
		p := make([]byte, 32)
		if _, err := io.ReadFull(x.c, p); err != nil {
			return nil, err
		}
		switch {
		case p[0] == 0: // 错误
			e := x11Error{p[1], p[10], byte(le.Uint16(p[8:]))}
			if le.Uint16(p[2:]) == x.seq {
				return nil, e
			}
			if earlier == nil {
				earlier = e
			}
		case p[0] == 1: // 应答
			extra := make([]byte, int(le.Uint32(p[4:]))*4)
			if _, err := io.ReadFull(x.c, extra); err != nil {
				return nil, err
			}
			if le.Uint16(p[2:]) != x.seq {
				continue
			}
			return append(p, extra...), earlier
		case p[0]&0x7f == 35: // GenericEvent：后面还有数据
			if _, err := io.CopyN(io.Discard, x.c, int64(le.Uint32(p[4:]))*4); err != nil {
				return nil, err
			}
		}
		// 其它事件（MappingNotify 等）不用处理
	}
}

// 等服务器处理完之前的请求，并取回它们的错误（相当于 XSync）
func (x *x11Conn) sync() error {
	_, err := x.roundTrip([]byte{43, 0, 0, 0}) // GetInputFocus
	return err
}

func (x *x11Conn) queryExtension(name string) (major byte, present bool, err error) {
	req := make([]byte, 8+pad4(len(name)))
	req[0] = 98
	le.PutUint16(req[4:], uint16(len(name)))
	copy(req[8:], name)
	r, err := x.roundTrip(req)
	if err != nil {
		return 0, false, err
	}
	return r[9], r[8] != 0, nil
}

func (x *x11Conn) initXTest() error {
	major, ok, err := x.queryExtension("XTEST")
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("X 服务器没有 XTEST 扩展")
	}
	x.xtest = major
	return nil
}

// XTestFakeInput：事件进入 X 服务器的输入管线，窗口收到的和真实设备的一样
func (x *x11Conn) fake(typ, detail byte, rootX, rootY int) error {
	req := make([]byte, 36)
	req[0], req[1] = x.xtest, 2
	req[4], req[5] = typ, detail
	if typ == x11Motion {
		le.PutUint32(req[12:], x.root)
		le.PutUint16(req[24:], uint16(int16(rootX)))
		le.PutUint16(req[26:], uint16(int16(rootY)))
	}
	return x.send(req)
}

func (x *x11Conn) queryPointer() (int, int, error) {
	req := make([]byte, 8)
	req[0] = 38
	le.PutUint32(req[4:], x.root)
	r, err := x.roundTrip(req)
	if err != nil {
		return 0, 0, err
	}
	return int(int16(le.Uint16(r[16:]))), int(int16(le.Uint16(r[18:]))), nil
}

func (x *x11Conn) atom(name string) (uint32, error) {
	if a, ok := x.atoms[name]; ok {
		return a, nil
	}
	req := make([]byte, 8+pad4(len(name)))
	req[0], req[1] = 16, 1 // InternAtom，只查已有的
	le.PutUint16(req[4:], uint16(len(name)))
	copy(req[8:], name)
	r, err := x.roundTrip(req)
	if err != nil {
		return 0, err
	}
	a := le.Uint32(r[8:])
	if a != 0 {
		x.atoms[name] = a
	}
	return a, nil
}

// 读窗口属性的前 words*4 字节；属性不存在时返回 nil
func (x *x11Conn) property(window, prop uint32, words int) ([]byte, error) {
	req := make([]byte, 24)
	req[0] = 20
	le.PutUint32(req[4:], window)
	le.PutUint32(req[8:], prop)
	le.PutUint32(req[20:], uint32(words))
	r, err := x.roundTrip(req)
	if err != nil {
		return nil, err
	}
	n := int(le.Uint32(r[16:])) * int(r[1]) / 8
	if r[1] == 0 || n > len(r)-32 {
		return nil, nil
	}
	return r[32 : 32+n], nil
}

func (x *x11Conn) inputFocus() (uint32, error) {
	r, err := x.roundTrip([]byte{43, 0, 0, 0})
	if err != nil {
		return 0, err
	}
	return le.Uint32(r[8:]), nil
}

func (x *x11Conn) parent(window uint32) (uint32, error) {
	req := make([]byte, 8)
	req[0] = 15 // QueryTree
	le.PutUint32(req[4:], window)
	r, err := x.roundTrip(req)
	if err != nil {
		return 0, err
	}
	return le.Uint32(r[12:]), nil
}

// 有键盘焦点的窗口属于哪个程序：进程号（_NET_WM_PID）和窗口类名（WM_CLASS）。
// 先看窗口管理器登记的活动窗口，没有就从焦点窗口往上找（焦点常在顶层窗口的子窗口上）
func (x *x11Conn) activeApp() (pid int, class string, err error) {
	var w uint32
	if a, e := x.atom("_NET_ACTIVE_WINDOW"); e != nil {
		return 0, "", e
	} else if a != 0 {
		v, e := x.property(x.root, a, 1)
		if e != nil {
			return 0, "", e
		}
		if len(v) >= 4 {
			w = le.Uint32(v)
		}
	}
	if w == 0 {
		if w, err = x.inputFocus(); err != nil {
			return 0, "", err
		}
	}
	pidAtom, err := x.atom("_NET_WM_PID")
	if err != nil {
		return 0, "", err
	}
	for depth := 0; depth < 8 && w > 1 && w != x.root; depth++ { // 0 = None，1 = PointerRoot
		if pidAtom != 0 && pid == 0 {
			if v, e := x.property(w, pidAtom, 1); e == nil && len(v) >= 4 {
				pid = int(le.Uint32(v))
			}
		}
		if class == "" {
			if v, e := x.property(w, x11AtomWMClass, 64); e == nil && len(v) > 0 {
				parts := strings.Split(strings.TrimRight(string(v), "\x00"), "\x00")
				class = parts[len(parts)-1] // "实例名\0类名\0"
			}
		}
		if pid != 0 && class != "" {
			break
		}
		p, e := x.parent(w)
		if e != nil {
			break // 窗口刚好被销毁
		}
		w = p
	}
	return pid, class, nil
}

// 键盘映射：keysyms[(键码-minKC)*per + 列]。第 0 列不按 Shift，第 1 列按 Shift
func (x *x11Conn) keyboardMapping() (keysyms []uint32, per int, err error) {
	req := []byte{101, 0, 0, 0, x.minKC, x.maxKC - x.minKC + 1, 0, 0}
	r, err := x.roundTrip(req)
	if err != nil {
		return nil, 0, err
	}
	per = int(r[1])
	n := (len(r) - 32) / 4
	keysyms = make([]uint32, n)
	for i := range keysyms {
		keysyms[i] = le.Uint32(r[32+i*4:])
	}
	if per == 0 || n < per*int(x.maxKC-x.minKC+1) {
		return nil, 0, errors.New("键盘映射的应答不完整")
	}
	return keysyms, per, nil
}

// 把一个键码临时映射成指定的字符（两列相同，按不按 Shift 都是它）；keysym 为 0 时清空
func (x *x11Conn) setKeycode(code byte, keysym uint32) error {
	req := make([]byte, 16)
	req[0], req[1] = 100, 1
	req[4], req[5] = code, 2
	le.PutUint32(req[8:], keysym)
	le.PutUint32(req[12:], keysym)
	return x.send(req)
}
