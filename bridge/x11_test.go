package main

// X11 系统级输入的协议测试：用一个假的 X 服务器（按 X11 协议文档独立解码请求）检查驱动发出的字节，
// 任何系统上都能跑（go test ./...）。它只能证明请求的格式和顺序正确，不能代替在真实 Linux 桌面上的测试。

import (
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

const (
	fakeRoot    = 0x123
	fakeTop     = 0x400001
	fakeChild   = 0x400002
	fakeXTest   = 132
	fakeMinKC   = 8
	fakeKeyCols = 4
)

type fakeX struct {
	ln     net.Listener
	cookie []byte

	mu     sync.Mutex
	px, py int
	keymap [248][fakeKeyCols]uint32
	shift  bool
	typed  []rune
	events []string
	class  string
	noEWMH bool
	maps   int // ChangeKeyboardMapping 的次数
}

func newFakeX(t *testing.T, cookie []byte) *fakeX {
	t.Helper()
	var ln net.Listener
	var err error
	for port := 6100; port < 6400; port++ { // DISPLAY 的 TCP 端口是 6000 + 显示号
		if ln, err = net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(port)); err == nil {
			break
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeX{ln: ln, cookie: cookie, class: "google-chrome\x00Google-chrome\x00"}
	set := func(code int, syms ...uint32) { copy(f.keymap[code-fakeMinKC][:], syms) }
	set(38, 'a', 'A')
	set(56, 'b') // 只写了小写：大写靠 Shift
	set(10, '1', '!')
	set(36, 0xff0d)
	set(65, ' ')
	set(50, 0xffe1)
	set(37, 0xffe3)
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go f.serve(c)
		}
	}()
	return f
}

func (f *fakeX) display() string {
	return "127.0.0.1:" + strconv.Itoa(f.ln.Addr().(*net.TCPAddr).Port-6000)
}

func (f *fakeX) serve(c net.Conn) {
	defer c.Close()
	head := make([]byte, 12)
	if _, err := io.ReadFull(c, head); err != nil || head[0] != 'l' || le.Uint16(head[2:]) != 11 {
		return
	}
	nameLen, dataLen := int(le.Uint16(head[6:])), int(le.Uint16(head[8:]))
	auth := make([]byte, pad4(nameLen)+pad4(dataLen))
	if _, err := io.ReadFull(c, auth); err != nil {
		return
	}
	if f.cookie != nil && (string(auth[:nameLen]) != "MIT-MAGIC-COOKIE-1" || string(auth[pad4(nameLen):pad4(nameLen)+dataLen]) != string(f.cookie)) {
		reason := "Invalid MIT-MAGIC-COOKIE-1 key"
		body := make([]byte, pad4(len(reason)))
		copy(body, reason)
		out := []byte{0, byte(len(reason)), 11, 0, 0, 0, 0, 0}
		le.PutUint16(out[6:], uint16(len(body)/4))
		c.Write(append(out, body...))
		return
	}
	body := make([]byte, 32+4+8+40)
	le.PutUint16(body[16:], 4) // 厂商名长度
	body[20], body[21], body[26], body[27] = 1, 1, fakeMinKC, 255
	copy(body[32:], "fake")
	screen := 32 + 4 + 8
	le.PutUint32(body[screen:], fakeRoot)
	le.PutUint16(body[screen+20:], 1920)
	le.PutUint16(body[screen+22:], 1080)
	out := []byte{1, 0, 11, 0, 0, 0, 0, 0}
	le.PutUint16(out[6:], uint16(len(body)/4))
	if _, err := c.Write(append(out, body...)); err != nil {
		return
	}

	var seq uint16
	for {
		h := make([]byte, 4)
		if _, err := io.ReadFull(c, h); err != nil {
			return
		}
		req := make([]byte, int(le.Uint16(h[2:]))*4)
		copy(req, h)
		if _, err := io.ReadFull(c, req[4:]); err != nil {
			return
		}
		seq++
		if out := f.handle(req, seq); out != nil {
			if _, err := c.Write(out); err != nil {
				return
			}
		}
	}
}

func fakeReply(seq uint16, data1 byte, extra []byte) []byte {
	r := make([]byte, 32+pad4(len(extra)))
	r[0], r[1] = 1, data1
	le.PutUint16(r[2:], seq)
	le.PutUint32(r[4:], uint32(pad4(len(extra))/4))
	copy(r[32:], extra)
	return r
}

func fakeError(seq uint16, code byte, req []byte) []byte {
	r := make([]byte, 32)
	r[1] = code
	le.PutUint16(r[2:], seq)
	le.PutUint16(r[8:], uint16(req[1]))
	r[10] = req[0]
	return r
}

func (f *fakeX) handle(req []byte, seq uint16) []byte {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch req[0] {
	case 98: // QueryExtension
		r := fakeReply(seq, 0, nil)
		if string(req[8:8+le.Uint16(req[4:])]) == "XTEST" {
			r[8], r[9] = 1, fakeXTest
		}
		return r
	case 16: // InternAtom
		r := fakeReply(seq, 0, nil)
		switch name := string(req[8 : 8+le.Uint16(req[4:])]); {
		case name == "_NET_ACTIVE_WINDOW" && !f.noEWMH:
			le.PutUint32(r[8:], 300)
		case name == "_NET_WM_PID":
			le.PutUint32(r[8:], 301)
		}
		return r
	case 20: // GetProperty
		window, prop := le.Uint32(req[4:]), le.Uint32(req[8:])
		u32 := func(v uint32) []byte {
			r := fakeReply(seq, 32, []byte{byte(v), byte(v >> 8), byte(v >> 16), byte(v >> 24)})
			le.PutUint32(r[16:], 1)
			return r
		}
		switch {
		case window == fakeRoot && prop == 300:
			return u32(fakeTop)
		case window == fakeTop && prop == 301:
			return u32(0x7ffffff0) // 不存在的进程：读不到路径，用窗口类名
		case window == fakeTop && prop == 67:
			r := fakeReply(seq, 8, []byte(f.class))
			le.PutUint32(r[16:], uint32(len(f.class)))
			return r
		}
		return fakeReply(seq, 0, nil)
	case 15: // QueryTree
		r := fakeReply(seq, 0, nil)
		parent := uint32(fakeRoot)
		if le.Uint32(req[4:]) == fakeChild {
			parent = fakeTop
		}
		le.PutUint32(r[12:], parent)
		return r
	case 38: // QueryPointer
		r := fakeReply(seq, 1, nil)
		le.PutUint16(r[16:], uint16(int16(f.px)))
		le.PutUint16(r[18:], uint16(int16(f.py)))
		return r
	case 43: // GetInputFocus
		r := fakeReply(seq, 0, nil)
		le.PutUint32(r[8:], fakeChild)
		return r
	case 101: // GetKeyboardMapping
		first, count := int(req[4]), int(req[5])
		extra := make([]byte, count*fakeKeyCols*4)
		for i := 0; i < count; i++ {
			for col, s := range f.keymap[first-fakeMinKC+i] {
				le.PutUint32(extra[(i*fakeKeyCols+col)*4:], s)
			}
		}
		return fakeReply(seq, fakeKeyCols, extra)
	case 100: // ChangeKeyboardMapping
		count, first, per := int(req[1]), int(req[4]), int(req[5])
		for i := 0; i < count; i++ {
			var row [fakeKeyCols]uint32
			for col := 0; col < per && col < fakeKeyCols; col++ {
				row[col] = le.Uint32(req[8+(i*per+col)*4:])
			}
			f.keymap[first-fakeMinKC+i] = row
		}
		f.maps++
		return nil
	case fakeXTest:
		if req[1] != 2 || len(req) != 36 {
			return fakeError(seq, 1, req)
		}
		typ, detail := req[4], req[5]
		switch typ {
		case x11Motion:
			if le.Uint32(req[12:]) != fakeRoot || detail != 0 {
				return fakeError(seq, 3, req)
			}
			f.px, f.py = int(int16(le.Uint16(req[24:]))), int(int16(le.Uint16(req[26:])))
		case x11ButtonPress:
			f.events = append(f.events, "down"+strconv.Itoa(int(detail)))
		case x11ButtonRelease:
			f.events = append(f.events, "up"+strconv.Itoa(int(detail)))
		case x11KeyPress, x11KeyRelease:
			if detail < fakeMinKC {
				return fakeError(seq, 2, req)
			}
			row := f.keymap[detail-fakeMinKC]
			sym := row[0]
			if f.shift && row[1] != 0 {
				sym = row[1]
			} else if f.shift && sym >= 'a' && sym <= 'z' {
				sym -= 32
			}
			switch {
			case sym == 0xffe1:
				f.shift = typ == x11KeyPress
			case typ == x11KeyRelease:
			case sym == 0xff0d:
				f.typed = append(f.typed, '\n')
			case sym == 0xffe3:
				f.events = append(f.events, "ctrl")
			case sym&0xff000000 == 0x01000000:
				f.typed = append(f.typed, rune(sym&0xffffff))
			case sym != 0 && sym < 0x100:
				f.typed = append(f.typed, rune(sym))
			default:
				f.typed = append(f.typed, '?') // 按了没有映射的键
			}
		default:
			return fakeError(seq, 2, req)
		}
		return nil
	}
	return fakeError(seq, 1, req)
}

func (f *fakeX) snapshot() (typed string, events string, borrowed int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for code := 200; code < 248; code++ {
		if f.keymap[code][0] != 0 {
			borrowed++
		}
	}
	return string(f.typed), strings.Join(f.events, " "), borrowed
}

func x11TestCtl(t *testing.T, f *fakeX, xauthority string) (*inputCtl, *x11Input) {
	t.Helper()
	d := newX11Input(f.display(), xauthority)
	in := newInputCtl()
	in.once.Do(func() {})
	in.d = d
	t.Cleanup(func() {
		if d.x != nil {
			d.x.close()
		}
	})
	return in, d
}

func x11Call(t *testing.T, in *inputCtl, method string, params any) any {
	t.Helper()
	raw, _ := json.Marshal(params)
	res, err := in.handle(method, raw)
	if err != nil {
		t.Fatalf("%s: %v", method, err)
	}
	return res
}

func TestX11MouseAndFront(t *testing.T) {
	f := newFakeX(t, nil)
	in, _ := x11TestCtl(t, f, "")
	st := x11Call(t, in, "input.status", nil).(map[string]any)
	if st["driver"] != "x11" || st["trusted"] != true || st["front"] != true {
		t.Fatalf("status = %v", st)
	}
	x11Call(t, in, "input.begin", nil)
	x11Call(t, in, "input.move", map[string]any{"points": []inputPoint{{X: 100, Y: 50}, {X: 640.4, Y: 480.6}}})
	cur := x11Call(t, in, "input.cursor", nil).(map[string]any)
	if cur["x"] != 640.0 || cur["y"] != 481.0 {
		t.Fatalf("cursor = %v", cur)
	}
	x11Call(t, in, "input.click", map[string]any{"count": 2})
	x11Call(t, in, "input.click", map[string]any{"button": "right"})
	x11Call(t, in, "input.wheel", map[string]any{"ticks": []inputTick{{DY: 120}, {DY: -53}, {DX: 60}}})
	_, events, _ := f.snapshot()
	if want := "down1 up1 down1 up1 down3 up3 down5 up5 down5 up5 down4 up4 down7 up7"; events != want {
		t.Fatalf("events = %q\n  want  %q", events, want)
	}

	// 用户动了鼠标：停下
	f.mu.Lock()
	f.px += 40
	f.mu.Unlock()
	if _, err := in.handle("input.click", nil); err != errInputUserMoved {
		t.Fatalf("动了鼠标之后 err = %v", err)
	}

	// 前台不是浏览器：一个事件都不发
	f.mu.Lock()
	f.class, f.events = "gnome-terminal-server\x00Gnome-terminal\x00", nil
	f.mu.Unlock()
	if _, err := in.handle("input.click", nil); err != errInputNotFront {
		t.Fatalf("前台是终端时 err = %v", err)
	}
	if _, err := in.handle("input.keys", json.RawMessage(`{"keys":[{"text":"a"}]}`)); err != errInputNotFront {
		t.Fatalf("前台是终端时按键 err = %v", err)
	}
	if typed, events, _ := f.snapshot(); typed != "" || events != "" {
		t.Fatalf("前台不是浏览器时仍然发了事件：%q %q", typed, events)
	}
}

func TestX11Keyboard(t *testing.T) {
	f := newFakeX(t, nil)
	in, d := x11TestCtl(t, f, "")
	x11Call(t, in, "input.keys", map[string]any{"keys": []inputKey{
		{Text: "a"}, {Text: "A"}, {Text: "B"}, {Text: "1"}, {Text: "!"}, {Text: " "}, {Key: "Enter"}, {Text: "é"}, {Text: "é"},
		{Key: "a", Mods: []string{"Control"}},
	}})
	typed, events, _ := f.snapshot()
	if want := "aAB1! \nééa"; typed != want {
		t.Fatalf("typed = %q, want %q", typed, want)
	}
	if events != "ctrl" {
		t.Fatalf("events = %q", events)
	}
	if f.maps != 1 { // 同一个字符只借一次键码
		t.Fatalf("改了 %d 次键盘映射，应为 1 次", f.maps)
	}
	if len(in.mods) != 0 || f.shift {
		t.Fatalf("修饰键没有松开：%v shift=%v", in.mods, f.shift)
	}

	// 中文等键盘上没有的字符：借空闲键码打出来，打完还原
	f.mu.Lock()
	f.typed = nil
	f.mu.Unlock()
	x11Call(t, in, "input.insert", map[string]any{"text": "你好，World！😀\n第二行 ok"})
	typed, _, borrowed := f.snapshot()
	if want := "你好，World！😀\n第二行 ok"; typed != want {
		t.Fatalf("typed = %q, want %q", typed, want)
	}
	if borrowed != 0 || len(d.temp) != 0 {
		t.Fatalf("借用的键码没有还原：%d 个，temp=%v", borrowed, d.temp)
	}

	if _, err := in.handle("input.keys", json.RawMessage(`{"keys":[{"key":"NoSuchKey"}]}`)); err == nil {
		t.Fatal("不认识的按键应当报错")
	}
}

// 服务器对没有应答的请求报错：错误要能取回来，连接还能继续用
func TestX11ErrorKeepsConnection(t *testing.T) {
	f := newFakeX(t, nil)
	_, d := x11TestCtl(t, f, "")
	if err := d.emit(99, 0, 0, 0); err == nil {
		t.Fatal("应当返回服务器的错误")
	} else if _, ok := err.(x11Error); !ok {
		t.Fatalf("err = %v", err)
	}
	if d.x == nil {
		t.Fatal("协议错误不应该断开连接")
	}
	if err := d.move(10, 20, 0, 0, ""); err != nil {
		t.Fatal(err)
	}
	if x, y, err := d.cursor(); err != nil || x != 10 || y != 20 {
		t.Fatalf("cursor = %v,%v %v", x, y, err)
	}
}

// 没有 _NET_ACTIVE_WINDOW（极简窗口管理器）：从焦点窗口往上找到顶层窗口
func TestX11FocusFallback(t *testing.T) {
	f := newFakeX(t, nil)
	f.noEWMH = true
	_, d := x11TestCtl(t, f, "")
	app, err := d.frontApp()
	if err != nil || !looksLikeChrome(app) {
		t.Fatalf("frontApp = %q, %v", app, err)
	}
}

func TestX11Auth(t *testing.T) {
	cookie := []byte("0123456789abcdef")
	f := newFakeX(t, cookie)
	number := strings.Split(f.display(), ":")[1]
	entry := func(family uint16, addr, num, name string, data []byte) []byte {
		var b []byte
		b = append(b, byte(family>>8), byte(family))
		for _, s := range [][]byte{[]byte(addr), []byte(num), []byte(name), data} {
			b = append(b, byte(len(s)>>8), byte(len(s)))
			b = append(b, s...)
		}
		return b
	}
	file := filepath.Join(t.TempDir(), "Xauthority")
	data := entry(256, "elsewhere", "99", "MIT-MAGIC-COOKIE-1", []byte("wrong-display-00"))
	data = append(data, entry(256, "elsewhere", number, "XDM-AUTHORIZATION-1", []byte("other-protocol-0"))...)
	data = append(data, entry(65535, "", number, "MIT-MAGIC-COOKIE-1", cookie)...)
	if err := os.WriteFile(file, data, 0o600); err != nil {
		t.Fatal(err)
	}
	_, good := x11TestCtl(t, f, file)
	if !good.trusted() {
		t.Fatal("带正确的 cookie 应当连得上")
	}
	_, bad := x11TestCtl(t, f, filepath.Join(t.TempDir(), "missing"))
	if _, err := bad.conn(); err == nil || !strings.Contains(err.Error(), "Invalid MIT-MAGIC-COOKIE-1") {
		t.Fatalf("没有 cookie 时 err = %v", err)
	}
}

func TestX11Address(t *testing.T) {
	for display, want := range map[string]string{
		":0":           "unix /tmp/.X11-unix/X0 0",
		":1.0":         "unix /tmp/.X11-unix/X1 1",
		"unix:12":      "unix /tmp/.X11-unix/X12 12",
		"10.0.0.5:2.1": "tcp 10.0.0.5:6002 2",
	} {
		network, addr, number, err := x11Address(display)
		if got := network + " " + addr + " " + number; err != nil || got != want {
			t.Errorf("%s → %q, %v（应为 %q）", display, got, err, want)
		}
	}
	if _, _, _, err := x11Address("wayland-0"); err == nil {
		t.Error("格式不对的 DISPLAY 应当报错")
	}
}
