import type {IncomingMessage} from './types';

interface DashboardOptions {
  port: number;
  feishuConnected: boolean;
  /** Dashboard 的「发送测试消息」把消息喂回 Gateway */
  onTestMessage: (msg: IncomingMessage) => void;
}

/**
 * 本地状态面板 + 模拟 webhook。跟飞书长连接无关，
 * 只在没配 APP_ID / APP_SECRET 时用来验证 Channel 流程。
 */
export async function startDashboard(opts: DashboardOptions) {
  const {Hono} = await import('hono');
  const {serve} = await import('@hono/node-server');

  const app = new Hono();

  // 模拟 webhook（Dashboard 测试用）
  app.post('/webhook/feishu', async (c) => {
    const body = await c.req.json();

    if (body.header?.event_type === 'im.message.receive_v1') {
      const event = body.event;
      if (event.message?.message_type === 'text') {
        const content = JSON.parse(event.message.content);
        const text = content.text?.replace(/@_user_\d+/g, '').trim();
        if (text) {
          opts.onTestMessage({
            channelId: event.message.chat_id || 'web-test',
            senderId: event.sender?.sender_id?.open_id || 'web-dashboard',
            senderName: event.sender?.sender_id?.open_id || 'web-dashboard',
            text,
            raw: body,
          });
        }
      }
    }

    return c.json({code: 0});
  });

  // 状态面板
  app.get('/', (c) => {
    const feishuStatus = opts.feishuConnected ? '已连接（Channel SDK 长连接）' : '未配置';
    const html = `<!DOCTYPE html>
<html lang="zh">
<head>
  <meta charset="UTF-8">
  <title>Super Agent — Channel Dashboard</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, system-ui, sans-serif; background: #0f172a; color: #e2e8f0; padding: 2rem; min-height: 100vh; }
    h1 { font-size: 1.5rem; margin-bottom: 0.5rem; }
    .subtitle { color: #94a3b8; margin-bottom: 2rem; }
    .card { background: #1e293b; border-radius: 8px; padding: 1.5rem; margin-bottom: 1rem; }
    .card h2 { font-size: 1rem; color: #38bdf8; margin-bottom: 0.75rem; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 0.75rem; }
    .badge-ok { background: #065f46; color: #6ee7b7; }
    .badge-off { background: #78350f; color: #fcd34d; }
    .endpoint { font-family: monospace; background: #334155; padding: 4px 8px; border-radius: 4px; font-size: 0.85rem; }
    ul { list-style: none; }
    li { margin-bottom: 0.5rem; }
    textarea { width: 100%; background: #334155; border: 1px solid #475569; color: #e2e8f0; border-radius: 6px; padding: 0.75rem; font-family: monospace; font-size: 0.85rem; resize: vertical; min-height: 60px; }
    button { background: #2563eb; color: white; border: none; padding: 0.5rem 1.5rem; border-radius: 6px; cursor: pointer; margin-top: 0.5rem; font-size: 0.9rem; }
    button:hover { background: #1d4ed8; }
    #result { margin-top: 0.75rem; padding: 0.75rem; background: #334155; border-radius: 6px; font-family: monospace; font-size: 0.8rem; white-space: pre-wrap; display: none; }
  </style>
</head>
<body>
  <h1>Super Agent v0.16</h1>
  <p class="subtitle">Channel Dashboard</p>

  <div class="card">
    <h2>Channel 状态</h2>
    <ul>
      <li><span class="badge ${opts.feishuConnected ? 'badge-ok' : 'badge-off'}">${feishuStatus}</span> feishu — 飞书 Bot 消息通道</li>
    </ul>
  </div>

  <div class="card">
    <h2>发送测试消息</h2>
    <p style="color: #94a3b8; font-size: 0.85rem; margin-bottom: 0.75rem;">通过模拟 webhook 发消息给 Agent，回复在终端查看</p>
    <textarea id="msg" placeholder="输入要发给 Agent 的消息...">你好</textarea>
    <button onclick="sendTest()">发送</button>
    <div id="result"></div>
  </div>

  <script>
    async function sendTest() {
      const text = document.getElementById('msg').value.trim();
      if (!text) return;
      const result = document.getElementById('result');
      result.style.display = 'block';
      result.textContent = '发送中...';
      try {
        const body = {
          header: { event_type: 'im.message.receive_v1' },
          event: {
            message: { message_type: 'text', content: JSON.stringify({ text }), chat_id: 'web-test' },
            sender: { sender_id: { open_id: 'web-dashboard' } }
          }
        };
        const res = await fetch('/webhook/feishu', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        const data = await res.json();
        result.textContent = 'OK — 查看终端输出';
      } catch (e) {
        result.textContent = e.message;
      }
    }
  </script>
</body>
</html>`;
    return c.html(html);
  });

  app.get('/health', (c) => c.text('OK'));

  const server = serve({fetch: app.fetch, port: opts.port});
  console.log(`    Dashboard: http://localhost:${opts.port}`);
  return server;
}
