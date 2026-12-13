// OpenAI 兼容 LLM 模拟器：给 e2e-ha-voice.mjs 提供非流式 function-calling 两轮脚本。
// 第 1 轮返回 ha_control tool_call；第 2 轮（带 tool 结果）返回口语确认。GET /__calls 查看请求。
import http from 'node:http';

const PORT = Number(process.argv[2] || 18000);
const calls = [];
let round = 0;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const json = (data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
  if (url.pathname === '/__calls') return json(calls);
  if (url.pathname === '/__reset') { round = 0; calls.length = 0; return json({ ok: true }); }
  if (url.pathname.endsWith('/chat/completions') && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const data = JSON.parse(body || '{}');
      calls.push({ round, tools: (data.tools || []).map((t) => t.function?.name), messages: data.messages });
      const hasToolResult = (data.messages || []).some((m) => m.role === 'tool');
      let message;
      if (!hasToolResult) {
        message = {
          role: 'assistant', content: '好嘞，这就开灯。',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ha_control', arguments: JSON.stringify({ entity_id: 'light.living_room', action: 'turn_on' }) } }],
        };
      } else {
        message = { role: 'assistant', content: '客厅灯已经打开啦，亮堂堂的。' };
      }
      round++;
      json({ choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] });
    });
    return;
  }
  json({ message: 'not found' }, 404);
});
server.listen(PORT, () => console.log(`LLM mock on http://127.0.0.1:${PORT}`));
