package main

// Linux（X11）的系统级输入：XTEST 扩展把鼠标键盘事件送进 X 服务器的输入管线，页面收到 isTrusted=true。
// 不需要 root，也不需要额外授权。只对 X11 窗口有效：Wayland 会话里以原生 Wayland 方式运行的浏览器收不到，
// 这时前台程序认不出是浏览器，所有动作都会被拒绝（不会打进别的程序）。
// 坐标是根窗口的物理像素；高分屏下和页面坐标的比例由插件按页面实际收到的位置校正。

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
)

const (
	x11WheelStep  = 53 // Chrome 在 X11 下滚轮一格滚动的像素数
	x11MapMaxAge  = 3 * time.Second
	x11SpareCount = 8
)

var x11Named = map[string]uint32{
	"enter": 0xff0d, "return": 0xff0d, "tab": 0xff09, " ": 0x20, "space": 0x20, "backspace": 0xff08, "escape": 0xff1b, "esc": 0xff1b,
	"delete": 0xffff, "home": 0xff50, "end": 0xff57, "pageup": 0xff55, "pagedown": 0xff56,
	"arrowleft": 0xff51, "arrowup": 0xff52, "arrowright": 0xff53, "arrowdown": 0xff54,
	"f1": 0xffbe, "f2": 0xffbf, "f3": 0xffc0, "f4": 0xffc1, "f5": 0xffc2, "f6": 0xffc3, "f7": 0xffc4, "f8": 0xffc5, "f9": 0xffc6, "f10": 0xffc7, "f11": 0xffc8, "f12": 0xffc9,
}

var x11Modifiers = map[string]uint32{"Shift": 0xffe1, "Control": 0xffe3, "Alt": 0xffe9, "Meta": 0xffeb}

// 按键名或单个字符 → keysym。Latin-1 的 keysym 就是码点，其它字符是 0x01000000 + 码点
func x11Keysym(name string) (uint32, bool) {
	if s, ok := x11Named[strings.ToLower(name)]; ok {
		return s, true
	}
	r := []rune(name)
	if len(r) != 1 {
		return 0, false
	}
	switch c := r[0]; {
	case (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff):
		return uint32(c), true
	case c >= 0x100:
		return 0x01000000 | uint32(c), true
	}
	return 0, false
}

type x11Input struct {
	display, xauthority string
	x                   *x11Conn

	keysyms []uint32 // 键盘映射的缓存
	per     int
	mapAt   time.Time
	spare   []byte          // 空闲的键码：临时映射成键盘上没有的字符
	next    int             // 下一个要用的空闲键码
	temp    map[uint32]byte // 已临时映射的字符 → 键码

	wheelX, wheelY float64 // 不足一格的滚动量
}

func newX11Input(display, xauthority string) *x11Input {
	return &x11Input{display: display, xauthority: xauthority, temp: map[uint32]byte{}}
}

func (d *x11Input) conn() (*x11Conn, error) {
	if d.x != nil {
		return d.x, nil
	}
	x, err := x11Dial(d.display, d.xauthority)
	if err != nil {
		return nil, err
	}
	if err := x.initXTest(); err != nil {
		x.close()
		return nil, err
	}
	d.x, d.keysyms, d.temp = x, nil, map[uint32]byte{}
	return x, nil
}

// 连接断了（X 服务器重启、注销后重新登录）：下次重新连接
func (d *x11Input) fail(err error) error {
	var xe x11Error
	if err != nil && !errors.As(err, &xe) && d.x != nil {
		d.x.close()
		d.x = nil
	}
	return err
}

func (d *x11Input) name() string { return "x11" }

func (d *x11Input) trusted() bool {
	_, err := d.conn()
	return err == nil
}

func (d *x11Input) promptTrust() {}

func (d *x11Input) cursor() (float64, float64, error) {
	x, err := d.conn()
	if err != nil {
		return 0, 0, err
	}
	px, py, err := x.queryPointer()
	return float64(px), float64(py), d.fail(err)
}

// 发一个事件并等服务器处理完（同时取回错误）
func (d *x11Input) emit(typ, detail byte, rx, ry int) error {
	x, err := d.conn()
	if err != nil {
		return err
	}
	if err := x.fake(typ, detail, rx, ry); err != nil {
		return d.fail(err)
	}
	return d.fail(x.sync())
}

func (d *x11Input) move(x, y, _, _ float64, _ string) error { // 按住键时移动就是拖拽，不用区分
	return d.emit(x11Motion, 0, int(x+0.5), int(y+0.5))
}

func (d *x11Input) button(name string, down bool, _ int, _, _ float64) error {
	detail := byte(1)
	switch name {
	case "middle":
		detail = 2
	case "right":
		detail = 3
	}
	typ := byte(x11ButtonRelease)
	if down {
		typ = x11ButtonPress
	}
	return d.emit(typ, detail, 0, 0)
}

// 滚轮在 X11 里是按键 4（上）5（下）6（左）7（右），按一次滚一格
func (d *x11Input) wheel(_, _, dx, dy float64) error {
	d.wheelX += dx
	d.wheelY += dy
	for _, axis := range []struct {
		acc      *float64
		neg, pos byte
	}{{&d.wheelY, 4, 5}, {&d.wheelX, 6, 7}} {
		n := int(*axis.acc / x11WheelStep)
		if rest := *axis.acc - float64(n)*x11WheelStep; rest >= x11WheelStep/2 {
			n++
		} else if rest <= -x11WheelStep/2 {
			n--
		}
		*axis.acc -= float64(n) * x11WheelStep
		detail := axis.pos
		if n < 0 {
			detail, n = axis.neg, -n
		}
		for ; n > 0; n-- {
			if err := d.emit(x11ButtonPress, detail, 0, 0); err != nil {
				return err
			}
			if err := d.emit(x11ButtonRelease, detail, 0, 0); err != nil {
				return err
			}
		}
	}
	return nil
}

func (d *x11Input) loadMap() error {
	if d.keysyms != nil && time.Since(d.mapAt) < x11MapMaxAge {
		return nil
	}
	x, err := d.conn()
	if err != nil {
		return err
	}
	keysyms, per, err := x.keyboardMapping()
	if err != nil {
		return d.fail(err)
	}
	d.keysyms, d.per, d.mapAt = keysyms, per, time.Now()
	used := map[byte]bool{}
	for _, c := range d.temp {
		used[c] = true
	}
	d.spare = d.spare[:0]
	for i := len(keysyms)/per - 1; i >= 0 && len(d.spare) < x11SpareCount; i-- { // 从后往前找：前面的键码多半是实体键
		code := x.minKC + byte(i)
		empty := true
		for _, s := range keysyms[i*per : (i+1)*per] {
			empty = empty && s == 0
		}
		if empty || used[code] {
			d.spare = append(d.spare, code)
		}
	}
	return nil
}

// 当前键盘映射下这个 keysym 在哪个键上、要不要按 Shift
func (d *x11Input) lookup(sym uint32) (code byte, shift, ok bool) {
	if c, ok := d.temp[sym]; ok {
		return c, false, true
	}
	if d.x == nil || d.per == 0 {
		return 0, false, false
	}
	for col := 0; col < 2 && col < d.per; col++ {
		for i := 0; i < len(d.keysyms)/d.per; i++ {
			if d.keysyms[i*d.per+col] == sym {
				return d.x.minKC + byte(i), col == 1, true
			}
		}
	}
	if sym >= 'A' && sym <= 'Z' { // 有的映射只写小写字母，大写靠 Shift
		if c, _, ok := d.lookup(sym + 32); ok {
			return c, true, true
		}
	}
	return 0, false, false
}

// 键盘上没有的字符：借一个空闲键码临时映射成它。轮流使用几个键码，刚按过的键不会马上被改掉
func (d *x11Input) borrow(sym uint32) (byte, error) {
	if len(d.spare) == 0 {
		return 0, errors.New("键盘映射里没有空闲的键码，打不出键盘上没有的字符")
	}
	code := d.spare[d.next%len(d.spare)]
	d.next++
	for s, c := range d.temp {
		if c == code {
			delete(d.temp, s)
		}
	}
	if err := d.x.setKeycode(code, sym); err != nil {
		return 0, d.fail(err)
	}
	if err := d.x.sync(); err != nil {
		return 0, d.fail(err)
	}
	d.temp[sym] = code
	time.Sleep(15 * time.Millisecond) // 等各程序收到映射变化
	return code, nil
}

func (d *x11Input) restoreBorrowed() {
	if d.x == nil || len(d.temp) == 0 {
		return
	}
	for s, c := range d.temp {
		_ = d.x.setKeycode(c, 0)
		delete(d.temp, s)
	}
	_ = d.fail(d.x.sync())
}

func (d *x11Input) shiftFor(text string) bool {
	sym, ok := x11Keysym(text)
	if !ok || d.loadMap() != nil {
		return false
	}
	_, shift, ok := d.lookup(sym)
	return ok && shift
}

func (d *x11Input) keyEvent(k inputKey, down bool, _ []string) error {
	name := k.Key
	if k.Text != "" {
		name = k.Text
	}
	sym, ok := x11Keysym(name)
	if !ok {
		return errors.New("不支持的按键：" + name)
	}
	if err := d.loadMap(); err != nil {
		return err
	}
	code, _, ok := d.lookup(sym)
	if !ok {
		if k.Text == "" || !down {
			return errors.New("不支持的按键：" + name)
		}
		var err error
		if code, err = d.borrow(sym); err != nil {
			return err
		}
	}
	typ := byte(x11KeyRelease)
	if down {
		typ = x11KeyPress
	}
	return d.emit(typ, code, 0, 0)
}

func (d *x11Input) modifier(name string, down bool, _ []string) error {
	sym, ok := x11Modifiers[name]
	if !ok {
		return errors.New("不支持的修饰键：" + name)
	}
	if err := d.loadMap(); err != nil {
		return err
	}
	code, _, ok := d.lookup(sym)
	if !ok {
		return errors.New("键盘映射里没有修饰键：" + name)
	}
	typ := byte(x11KeyRelease)
	if down {
		typ = x11KeyPress
	}
	return d.emit(typ, code, 0, 0)
}

// 直接打出文字（中文等）：键盘上有的字符按键，没有的借空闲键码，不占用剪贴板
func (d *x11Input) insertText(text string) error {
	if err := d.loadMap(); err != nil {
		return err
	}
	defer d.restoreBorrowed()
	shiftCode, _, hasShift := d.lookup(x11Modifiers["Shift"])
	for _, r := range text {
		sym, ok := x11Keysym(string(r))
		if r == '\n' {
			sym, ok = x11Named["enter"], true
		} else if r == '\t' {
			sym, ok = x11Named["tab"], true
		}
		if !ok {
			return fmt.Errorf("打不出这个字符：%q", r)
		}
		code, shift, found := d.lookup(sym)
		if !found || (shift && !hasShift) {
			var err error
			if code, err = d.borrow(sym); err != nil {
				return err
			}
			shift = false
		}
		if shift {
			if err := d.emit(x11KeyPress, shiftCode, 0, 0); err != nil {
				return err
			}
		}
		err := d.emit(x11KeyPress, code, 0, 0)
		if err == nil {
			time.Sleep(4 * time.Millisecond)
			err = d.emit(x11KeyRelease, code, 0, 0)
		}
		if shift {
			if e := d.emit(x11KeyRelease, shiftCode, 0, 0); err == nil {
				err = e
			}
		}
		if err != nil {
			return err
		}
		time.Sleep(4 * time.Millisecond)
	}
	return nil
}

// 有键盘焦点的程序：能读到进程的路径就用路径，否则用窗口类名（Google-chrome、Microsoft-edge…）
func (d *x11Input) frontApp() (string, error) {
	x, err := d.conn()
	if err != nil {
		return "", err
	}
	pid, class, err := x.activeApp()
	if err != nil {
		return "", d.fail(err)
	}
	if pid > 0 {
		if exe, e := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid)); e == nil && exe != "" {
			return exe, nil
		}
	}
	return strings.ReplaceAll(class, "-", " "), nil
}
