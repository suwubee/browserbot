package main

// MCP 会话：每个接入的 AI（Claude Code、Cursor 等）一个会话号。插件据此给 AI 正在操作的标签页打上「谁在操作」的标签，
// 别的 AI 只能看、不能操作。会话号在 initialize 时经 Mcp-Session-Id 响应头发给客户端，之后每次请求带上；
// stdio 方式由转发程序代为保存，客户端退出时转发程序发 DELETE 结束会话，插件随即释放它的标签。
// 服务重启后不认识旧会话号：照样接受（插件那边还记得它的名字和标签），不要求客户端重新握手。

import (
	"crypto/rand"
	"encoding/hex"
	"sync"
	"time"
)

type mcpSession struct {
	ID       string
	Client   string // initialize 里客户端自报的名字（clientInfo.name），插件据此起「Claude Code #1」这样的名字
	LastSeen time.Time
}

type mcpSessions struct {
	mu sync.Mutex
	m  map[string]*mcpSession
}

func newMcpSessions() *mcpSessions { return &mcpSessions{m: map[string]*mcpSession{}} }

// 规范要求会话号只含可见 ASCII 字符
func validSessionID(id string) bool {
	if id == "" || len(id) > 128 {
		return false
	}
	for i := 0; i < len(id); i++ {
		if id[i] < 0x21 || id[i] > 0x7e {
			return false
		}
	}
	return true
}

func (ss *mcpSessions) create(client string) *mcpSession {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	sess := &mcpSession{ID: hex.EncodeToString(b), Client: client, LastSeen: time.Now()}
	ss.mu.Lock()
	ss.m[sess.ID] = sess
	ss.mu.Unlock()
	return sess
}

// 取会话（不认识的会话号也接受：服务重启前建立的会话）
func (ss *mcpSessions) get(id string) *mcpSession {
	ss.mu.Lock()
	defer ss.mu.Unlock()
	sess := ss.m[id]
	if sess == nil {
		sess = &mcpSession{ID: id}
		ss.m[id] = sess
	}
	sess.LastSeen = time.Now()
	return sess
}

func (ss *mcpSessions) remove(id string) {
	ss.mu.Lock()
	delete(ss.m, id)
	ss.mu.Unlock()
}

func (ss *mcpSessions) count() int {
	ss.mu.Lock()
	defer ss.mu.Unlock()
	return len(ss.m)
}

// 传给插件的身份：插件用 id 区分 AI，用 client 起名字
func (sess *mcpSession) agent() map[string]any {
	if sess == nil {
		return nil
	}
	a := map[string]any{"id": "mcp:" + sess.ID}
	if sess.Client != "" {
		a["client"] = sess.Client
	}
	return a
}

// 一条（或一批）MCP 消息的上下文：当前会话；initialize 新建的会话号由 HTTP 层写进响应头
type mcpCtx struct {
	session *mcpSession
	created string
}

// 会话结束：让插件释放这个 AI 占用的标签页。插件没连上时不为此打开浏览器
func (s *service) releaseAgent(id string) {
	if s.extConn() == nil {
		return
	}
	_, _ = s.call("releaseAgent", map[string]any{"agent": map[string]any{"id": "mcp:" + id}}, 10*time.Second)
}
