package main

// 远程 CDP：连接 Chrome 的 --remote-debugging-port，按标签页 Target.attachToTarget(flatten)
// 建会话；页面上不出现「正在调试此浏览器」提示条。插件引擎选「远程 CDP」时经本服务转发。

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type cdpClient struct {
	s          *service
	connecting sync.Mutex
	mu         sync.Mutex
	ws         *wsConn
	seq        int64
	pending    map[int64]chan rpcResult
	byTarget   map[string]string // targetId → sessionId
	bySession  map[string]string // sessionId → targetId
}

func newCDP(s *service) *cdpClient {
	return &cdpClient{s: s, pending: map[int64]chan rpcResult{}, byTarget: map[string]string{}, bySession: map[string]string{}}
}

func (c *cdpClient) base() string {
	a := c.s.cdpAddr
	if a == "" {
		a = "9222"
	}
	if strings.Trim(a, "0123456789") == "" {
		return "http://127.0.0.1:" + a
	}
	return strings.TrimRight(a, "/")
}

func (c *cdpClient) status() map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return map[string]any{"endpoint": c.base(), "connected": c.ws != nil, "sessions": len(c.byTarget)}
}

func (c *cdpClient) connect() error {
	c.connecting.Lock()
	defer c.connecting.Unlock()
	c.mu.Lock()
	connected := c.ws != nil
	c.mu.Unlock()
	if connected {
		return nil
	}
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Get(c.base() + "/json/version")
	if err != nil {
		return fmt.Errorf("连不上 Chrome 远程调试端口 %s：请用 tools/ 下的「远程模式」脚本启动 Chrome（--remote-debugging-port + 独立用户目录）", c.base())
	}
	defer resp.Body.Close()
	var ver struct {
		WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
		Browser              string `json:"Browser"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&ver); err != nil || ver.WebSocketDebuggerURL == "" {
		return errors.New("Chrome 远程调试端口没有返回 webSocketDebuggerUrl")
	}
	ws, err := wsDial(ver.WebSocketDebuggerURL)
	if err != nil {
		return errors.New("Chrome 远程调试 WebSocket 连接失败：" + err.Error())
	}
	c.mu.Lock()
	c.ws = ws
	c.mu.Unlock()
	go c.readLoop(ws)
	logf("已连接 Chrome 远程调试：%s", ver.Browser)
	return nil
}

func (c *cdpClient) call(method string, params json.RawMessage, sessionID string) (json.RawMessage, error) {
	c.mu.Lock()
	ws := c.ws
	c.mu.Unlock()
	if ws == nil {
		return nil, errors.New("未连接 Chrome 远程调试端口")
	}
	if len(params) == 0 || string(params) == "null" {
		params = json.RawMessage("{}")
	}
	id := atomic.AddInt64(&c.seq, 1)
	ch := make(chan rpcResult, 1)
	c.mu.Lock()
	c.pending[id] = ch
	c.mu.Unlock()
	msg := map[string]any{"id": id, "method": method, "params": params}
	if sessionID != "" {
		msg["sessionId"] = sessionID
	}
	if err := ws.sendJSON(msg); err != nil {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, err
	}
	select {
	case r := <-ch:
		return r.result, r.err
	case <-time.After(2 * time.Minute):
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, fmt.Errorf("CDP %s 超时", method)
	}
}

func (c *cdpClient) readLoop(ws *wsConn) {
	for {
		raw, err := ws.read()
		if err != nil {
			break
		}
		var m struct {
			ID     int64           `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *struct {
				Message string `json:"message"`
			} `json:"error"`
			Method    string          `json:"method"`
			Params    json.RawMessage `json:"params"`
			SessionID string          `json:"sessionId"`
		}
		if json.Unmarshal(raw, &m) != nil {
			continue
		}
		if m.ID != 0 {
			c.mu.Lock()
			ch, ok := c.pending[m.ID]
			delete(c.pending, m.ID)
			c.mu.Unlock()
			if ok {
				if m.Error != nil {
					ch <- rpcResult{err: errors.New(m.Error.Message)}
				} else {
					ch <- rpcResult{result: m.Result}
				}
			}
			continue
		}
		if m.Method == "Target.detachedFromTarget" {
			var p struct {
				SessionID string `json:"sessionId"`
			}
			_ = json.Unmarshal(m.Params, &p)
			c.mu.Lock()
			t, ok := c.bySession[p.SessionID]
			if ok {
				delete(c.bySession, p.SessionID)
				delete(c.byTarget, t)
			}
			c.mu.Unlock()
			if ok {
				c.s.sendExt(map[string]any{"type": "cdpDetached", "targetId": t})
			}
			continue
		}
		if m.SessionID != "" {
			c.mu.Lock()
			t := c.bySession[m.SessionID]
			c.mu.Unlock()
			if t != "" {
				c.s.sendExt(map[string]any{"type": "cdpEvent", "targetId": t, "method": m.Method, "params": m.Params})
			}
		}
	}
	ws.close(1000)
	c.mu.Lock()
	if c.ws != ws {
		c.mu.Unlock()
		return
	}
	c.ws = nil
	pend := c.pending
	c.pending = map[int64]chan rpcResult{}
	targets := make([]string, 0, len(c.byTarget))
	for t := range c.byTarget {
		targets = append(targets, t)
	}
	c.byTarget, c.bySession = map[string]string{}, map[string]string{}
	c.mu.Unlock()
	for _, ch := range pend {
		ch <- rpcResult{err: errors.New("Chrome 远程调试连接已断开")}
	}
	for _, t := range targets {
		c.s.sendExt(map[string]any{"type": "cdpDetached", "targetId": t})
	}
}

func (c *cdpClient) detachAll() {
	c.mu.Lock()
	sessions := make([]string, 0, len(c.bySession))
	for sid := range c.bySession {
		sessions = append(sessions, sid)
	}
	c.byTarget, c.bySession = map[string]string{}, map[string]string{}
	c.mu.Unlock()
	for _, sid := range sessions {
		go c.call("Target.detachFromTarget", json.RawMessage(fmt.Sprintf(`{"sessionId":%q}`, sid)), "")
	}
}

// 插件发来的请求：cdp.attach / cdp.send / cdp.detach
func (s *service) handleExtReq(conn *wsConn, id int64, method string, params json.RawMessage) {
	reply := func(result any, err error) {
		msg := map[string]any{"type": "res", "id": id}
		if err != nil {
			msg["error"] = err.Error()
		} else {
			msg["result"] = result
		}
		_ = conn.sendJSON(msg)
	}
	var p struct {
		TargetID string          `json:"targetId"`
		Method   string          `json:"method"`
		Params   json.RawMessage `json:"params"`
	}
	_ = json.Unmarshal(params, &p)
	if strings.HasPrefix(method, "input.") {
		reply(s.input.handle(method, params))
		return
	}
	c := s.cdp
	switch method {
	case "cdp.attach":
		if err := c.connect(); err != nil {
			reply(nil, err)
			return
		}
		c.mu.Lock()
		_, has := c.byTarget[p.TargetID]
		c.mu.Unlock()
		if !has {
			res, err := c.call("Target.attachToTarget", json.RawMessage(fmt.Sprintf(`{"targetId":%q,"flatten":true}`, p.TargetID)), "")
			if err != nil {
				reply(nil, err)
				return
			}
			var r struct {
				SessionID string `json:"sessionId"`
			}
			_ = json.Unmarshal(res, &r)
			c.mu.Lock()
			c.byTarget[p.TargetID] = r.SessionID
			c.bySession[r.SessionID] = p.TargetID
			c.mu.Unlock()
		}
		reply(map[string]any{"ok": true}, nil)
	case "cdp.send":
		c.mu.Lock()
		sid := c.byTarget[p.TargetID]
		c.mu.Unlock()
		if sid == "" {
			reply(nil, errors.New("该标签页未通过远程 CDP 接管"))
			return
		}
		res, err := c.call(p.Method, p.Params, sid)
		if err != nil {
			reply(nil, err)
			return
		}
		reply(res, nil)
	case "cdp.detach":
		c.mu.Lock()
		sid := c.byTarget[p.TargetID]
		if sid != "" {
			delete(c.byTarget, p.TargetID)
			delete(c.bySession, sid)
		}
		c.mu.Unlock()
		if sid != "" {
			_, _ = c.call("Target.detachFromTarget", json.RawMessage(fmt.Sprintf(`{"sessionId":%q}`, sid)), "")
		}
		reply(map[string]any{"ok": true}, nil)
	default:
		reply(nil, errors.New("未知请求 "+method))
	}
}
