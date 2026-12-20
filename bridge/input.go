package main

// 系统级输入：真实的鼠标键盘事件（macOS CGEvent，Windows SendInput）。事件经过操作系统，页面收到的是
// isTrusted=true，不需要调试接口和启动参数，也没有提示条；代价是运行时占用用户真实的鼠标键盘。
// 只接受插件连接（/ext）发来的请求，并且防止动到别的程序：
//   - 每个动作之前确认前台是浏览器，键盘每个键都确认，否则停下，按键不会打进别的程序
//   - 每个动作之前确认指针还在上次的位置，用户动了鼠标就停下
//   - 运行结束或插件断开时松开所有按住的键
// 页面坐标到屏幕坐标的换算、按下前确认指针到位都在插件里（extension/lib/runner.js）。

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"time"
)

// 错误码由插件按界面语言显示
var (
	errInputUnsupported = errors.New("input:unsupported")
	errInputDenied      = errors.New("input:denied")
	errInputNotFront    = errors.New("input:not_front")
	errInputUserMoved   = errors.New("input:user_moved")
)

type inputPoint struct {
	X  float64 `json:"x"`
	Y  float64 `json:"y"`
	DT float64 `json:"dt"` // 距上一点的毫秒数
}

type inputKey struct {
	Key  string   `json:"key,omitempty"`  // 按键名：Enter、Tab、a…
	Text string   `json:"text,omitempty"` // 或者要打出的一个字符
	Mods []string `json:"mods,omitempty"` // Control / Shift / Alt / Meta
	Hold float64  `json:"hold,omitempty"` // 按住多久（毫秒）
	Gap  float64  `json:"gap,omitempty"`  // 这个键按下到下一个键按下（毫秒）
}

type inputTick struct {
	DX float64 `json:"dx"`
	DY float64 `json:"dy"` // 正数向下（与页面滚动方向相同）
	DT float64 `json:"dt"`
}

// 各系统的实现：input_darwin.go、input_windows.go；测试用 helperInput
type inputDriver interface {
	name() string
	trusted() bool
	promptTrust()
	cursor() (x, y float64, err error)
	move(x, y, dx, dy float64, held string) error
	button(name string, down bool, clicks int, x, y float64) error
	shiftFor(text string) bool
	keyEvent(k inputKey, down bool, mods []string) error
	modifier(name string, down bool, mods []string) error
	insertText(text string) error
	wheel(x, y, dx, dy float64) error
	frontApp() (string, error)
}

type inputCtl struct {
	mu      sync.Mutex
	once    sync.Once
	d       inputDriver
	hasLast bool
	lastX   float64
	lastY   float64
	buttons map[string]bool // 按住的鼠标键
	mods    map[string]bool // 按住的修饰键
}

const inputTolerance = 3 // 指针偏离上次位置超过这么多就算用户动了鼠标（px）

func newInputCtl() *inputCtl {
	return &inputCtl{buttons: map[string]bool{}, mods: map[string]bool{}}
}

func (in *inputCtl) driver() inputDriver {
	in.once.Do(func() {
		if spec := os.Getenv("BROWSERBOT_INPUT_HELPER"); spec != "" {
			d, err := newHelperInput(spec)
			if err != nil {
				logf("系统级输入：测试程序启动失败：%v", err)
				return
			}
			in.d = d
			return
		}
		in.d = newOSInput()
	})
	return in.d
}

func sleepMs(ms float64) {
	if ms > 0 {
		time.Sleep(time.Duration(ms * float64(time.Millisecond)))
	}
}

// 能发事件吗：系统支持、已授权、前台是浏览器
func (in *inputCtl) ready() error {
	d := in.driver()
	if d == nil {
		return errInputUnsupported
	}
	if !d.trusted() {
		return errInputDenied
	}
	return in.requireFront()
}

func (in *inputCtl) requireFront() error {
	app, err := in.d.frontApp()
	if err != nil {
		return err
	}
	if !looksLikeChrome(app) {
		return errInputNotFront
	}
	return nil
}

// 指针是否还在上次的位置（lag：事件发出后系统更新位置可能晚一两帧，移动途中要放宽）
func (in *inputCtl) checkUser(lag float64) error {
	if !in.hasLast {
		return nil
	}
	x, y, err := in.d.cursor()
	if err != nil {
		return err
	}
	if math.Hypot(x-in.lastX, y-in.lastY) > inputTolerance+lag {
		in.hasLast = false
		in.releaseHeld()
		return errInputUserMoved
	}
	return nil
}

func (in *inputCtl) setLast(x, y float64) {
	in.hasLast, in.lastX, in.lastY = true, x, y
}

func (in *inputCtl) playMove(points []inputPoint) (map[string]any, error) {
	if err := in.ready(); err != nil {
		return nil, err
	}
	if err := in.checkUser(0); err != nil {
		return nil, err
	}
	px, py, err := in.d.cursor()
	if err != nil {
		return nil, err
	}
	held := ""
	for b := range in.buttons {
		held = b
	}
	t0 := time.Now()
	due, seg, prevSeg := 0.0, 0.0, 0.0
	for _, p := range points {
		due += p.DT
		sleepMs(due - float64(time.Since(t0))/float64(time.Millisecond))
		if err := in.checkUser(seg + prevSeg); err != nil {
			return nil, err
		}
		dx, dy := p.X-px, p.Y-py
		if err := in.d.move(p.X, p.Y, dx, dy, held); err != nil {
			return nil, err
		}
		prevSeg, seg = seg, math.Hypot(dx, dy)
		px, py = p.X, p.Y
		in.setLast(px, py)
	}
	return map[string]any{"x": px, "y": py}, nil
}

func (in *inputCtl) press(name string, down bool, clicks int) error {
	x, y, err := in.d.cursor()
	if err != nil {
		return err
	}
	if in.hasLast { // 系统更新指针位置可能晚一帧：以刚发出的位置为准
		x, y = in.lastX, in.lastY
	}
	if err := in.d.button(name, down, clicks, x, y); err != nil {
		return err
	}
	if down {
		in.buttons[name] = true
	} else {
		delete(in.buttons, name)
	}
	return nil
}

func (in *inputCtl) playClick(name string, count int, hold, gap float64) error {
	if err := in.ready(); err != nil {
		return err
	}
	if err := in.checkUser(0); err != nil {
		return err
	}
	for i := 1; i <= count; i++ {
		if err := in.press(name, true, i); err != nil {
			return err
		}
		sleepMs(hold)
		if err := in.press(name, false, i); err != nil {
			return err
		}
		if i < count {
			sleepMs(gap)
		}
	}
	return nil
}

func (in *inputCtl) playKeys(keys []inputKey) error {
	for _, k := range keys {
		if err := in.ready(); err != nil { // 每个键都确认前台，绝不打进别的程序
			in.releaseHeld()
			return err
		}
		if err := in.checkUser(0); err != nil {
			return err
		}
		mods := append([]string{}, k.Mods...)
		if k.Text != "" && in.d.shiftFor(k.Text) {
			mods = append(mods, "Shift")
		}
		active := []string{}
		for _, m := range mods {
			active = append(active, m)
			if err := in.d.modifier(m, true, active); err != nil {
				in.releaseHeld()
				return err
			}
			in.mods[m] = true
		}
		if len(mods) > 0 && k.Hold > 0 {
			sleepMs(10)
		}
		if err := in.d.keyEvent(k, true, active); err != nil {
			in.releaseHeld()
			return err
		}
		sleepMs(k.Hold)
		if err := in.d.keyEvent(k, false, active); err != nil {
			in.releaseHeld()
			return err
		}
		for i := len(mods) - 1; i >= 0; i-- {
			active = active[:i]
			if err := in.d.modifier(mods[i], false, active); err != nil {
				in.releaseHeld()
				return err
			}
			delete(in.mods, mods[i])
		}
		sleepMs(k.Gap - k.Hold)
	}
	return nil
}

func (in *inputCtl) playWheel(ticks []inputTick) error {
	if err := in.ready(); err != nil {
		return err
	}
	if err := in.checkUser(0); err != nil {
		return err
	}
	for _, t := range ticks {
		sleepMs(t.DT)
		x, y, err := in.d.cursor()
		if err != nil {
			return err
		}
		if err := in.d.wheel(x, y, t.DX, t.DY); err != nil {
			return err
		}
	}
	return nil
}

// 松开所有按住的键（出错、运行结束、插件断开）
func (in *inputCtl) releaseHeld() {
	if in.d == nil {
		return
	}
	for b := range in.buttons {
		if x, y, err := in.d.cursor(); err == nil {
			_ = in.d.button(b, false, 1, x, y)
		}
		delete(in.buttons, b)
	}
	for m := range in.mods {
		_ = in.d.modifier(m, false, nil)
		delete(in.mods, m)
	}
}

func (in *inputCtl) release() {
	in.mu.Lock()
	defer in.mu.Unlock()
	in.releaseHeld()
	in.hasLast = false
}

func (in *inputCtl) status() map[string]any {
	d := in.driver()
	st := map[string]any{"supported": d != nil, "os": runtime.GOOS}
	if d != nil {
		st["driver"] = d.name()
		st["trusted"] = d.trusted()
		if app, err := d.frontApp(); err == nil {
			st["front"] = looksLikeChrome(app)
		}
	}
	return st
}

func (in *inputCtl) handle(method string, raw json.RawMessage) (any, error) {
	in.mu.Lock()
	defer in.mu.Unlock()
	var p struct {
		Points []inputPoint `json:"points"`
		Button string       `json:"button"`
		Down   bool         `json:"down"`
		Count  int          `json:"count"`
		Hold   float64      `json:"hold"`
		Gap    float64      `json:"gap"`
		Keys   []inputKey   `json:"keys"`
		Text   string       `json:"text"`
		Ticks  []inputTick  `json:"ticks"`
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
	}
	if p.Button == "" {
		p.Button = "left"
	}
	ok := map[string]any{"ok": true}
	switch method {
	case "input.status":
		return in.status(), nil
	case "input.prompt":
		if d := in.driver(); d != nil {
			d.promptTrust()
		}
		return in.status(), nil
	case "input.begin": // 开始运行或人工操作之后：以指针现在的位置为准
		in.hasLast = false
		if err := in.ready(); err != nil {
			return nil, err
		}
		return ok, nil
	case "input.cursor":
		if in.driver() == nil {
			return nil, errInputUnsupported
		}
		x, y, err := in.d.cursor()
		if err != nil {
			return nil, err
		}
		return map[string]any{"x": x, "y": y}, nil
	case "input.move":
		return in.playMove(p.Points)
	case "input.click":
		if p.Count < 1 {
			p.Count = 1
		}
		if err := in.playClick(p.Button, p.Count, p.Hold, p.Gap); err != nil {
			in.releaseHeld()
			return nil, err
		}
		return ok, nil
	case "input.button": // 拖拽：单独按下、松开
		if err := in.ready(); err != nil {
			in.releaseHeld()
			return nil, err
		}
		if err := in.checkUser(0); err != nil {
			return nil, err
		}
		if err := in.press(p.Button, p.Down, 1); err != nil {
			return nil, err
		}
		return ok, nil
	case "input.keys":
		if err := in.playKeys(p.Keys); err != nil {
			return nil, err
		}
		return ok, nil
	case "input.insert":
		if err := in.ready(); err != nil {
			return nil, err
		}
		if err := in.d.insertText(p.Text); err != nil {
			return nil, err
		}
		return ok, nil
	case "input.wheel":
		if err := in.playWheel(p.Ticks); err != nil {
			return nil, err
		}
		return ok, nil
	case "input.release":
		in.releaseHeld()
		in.hasLast = false
		return ok, nil
	}
	return nil, errors.New("未知请求 " + method)
}

// ---------- 美式键盘布局下要按 Shift 的字符（macOS 用；Windows 按当前布局问系统） ----------
const shiftedASCII = `~!@#$%^&*()_+{}|:"<>?`

func asciiNeedsShift(text string) bool {
	if len(text) != 1 {
		return false
	}
	c := text[0]
	return (c >= 'A' && c <= 'Z') || strings.IndexByte(shiftedASCII, c) >= 0
}

// ---------- 测试用：协议与驱动一一对应的外部程序（每行一个 JSON），不碰真实的鼠标键盘 ----------
type helperInput struct {
	mu  sync.Mutex
	in  io.WriteCloser
	out *bufio.Reader
}

func newHelperInput(spec string) (*helperInput, error) {
	var argv []string
	if err := json.Unmarshal([]byte(spec), &argv); err != nil || len(argv) == 0 {
		return nil, fmt.Errorf("BROWSERBOT_INPUT_HELPER 应为 JSON 数组：%w", err)
	}
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Stderr = os.Stderr
	w, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	r, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &helperInput{in: w, out: bufio.NewReader(r)}, nil
}

func (h *helperInput) call(op string, m map[string]any) (map[string]any, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if m == nil {
		m = map[string]any{}
	}
	m["op"] = op
	b, _ := json.Marshal(m)
	if _, err := h.in.Write(append(b, '\n')); err != nil {
		return nil, err
	}
	line, err := h.out.ReadBytes('\n')
	if err != nil {
		return nil, err
	}
	var res map[string]any
	if err := json.Unmarshal(line, &res); err != nil {
		return nil, err
	}
	if e, _ := res["error"].(string); e != "" {
		return nil, errors.New(e)
	}
	return res, nil
}

func (h *helperInput) name() string { return "helper" }
func (h *helperInput) trusted() bool {
	r, err := h.call("trusted", nil)
	ok, _ := r["trusted"].(bool)
	return err == nil && ok
}
func (h *helperInput) promptTrust() { _, _ = h.call("prompt", nil) }
func (h *helperInput) cursor() (float64, float64, error) {
	r, err := h.call("cursor", nil)
	if err != nil {
		return 0, 0, err
	}
	x, _ := r["x"].(float64)
	y, _ := r["y"].(float64)
	return x, y, nil
}
func (h *helperInput) move(x, y, dx, dy float64, held string) error {
	_, err := h.call("move", map[string]any{"x": x, "y": y, "dx": dx, "dy": dy, "held": held})
	return err
}
func (h *helperInput) button(name string, down bool, clicks int, x, y float64) error {
	_, err := h.call("button", map[string]any{"button": name, "down": down, "clicks": clicks, "x": x, "y": y})
	return err
}
func (h *helperInput) shiftFor(text string) bool { return asciiNeedsShift(text) }
func (h *helperInput) keyEvent(k inputKey, down bool, mods []string) error {
	_, err := h.call("key", map[string]any{"key": k.Key, "text": k.Text, "down": down, "mods": mods})
	return err
}
func (h *helperInput) modifier(name string, down bool, mods []string) error {
	_, err := h.call("modifier", map[string]any{"name": name, "down": down, "mods": mods})
	return err
}
func (h *helperInput) insertText(text string) error {
	_, err := h.call("text", map[string]any{"text": text})
	return err
}
func (h *helperInput) wheel(x, y, dx, dy float64) error {
	_, err := h.call("wheel", map[string]any{"x": x, "y": y, "dx": dx, "dy": dy})
	return err
}
func (h *helperInput) frontApp() (string, error) {
	r, err := h.call("front", nil)
	if err != nil {
		return "", err
	}
	s, _ := r["app"].(string)
	return s, nil
}
