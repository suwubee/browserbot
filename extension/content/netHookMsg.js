// 一次性标记：注册 / 注入网络挂钩时放在 netHook.js 前面，表示本次监听要逐条记录 SSE / WebSocket 消息，
// 使页面加载时（document_start）就建立的连接也能被记录。netHook.js 读取后立即删除，页面脚本看不到。
globalThis.__bbNetMsg = 1;
