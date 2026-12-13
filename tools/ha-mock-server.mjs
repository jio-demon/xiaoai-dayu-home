// HA 模拟器：给 e2e-ha.mjs 提供 /api/、/api/states、/api/services，带 CORS 与调用日志。
// 用法：node tools/ha-mock-server.mjs [port]；GET /__calls 查看服务调用记录。
import http from 'node:http';

const PORT = Number(process.argv[2] || 18123);
const TOKEN = 'e2e-ha-token-abcdef123456';
const states = [
  { entity_id: 'light.living_room', state: 'off', attributes: { friendly_name: '客厅灯', supported_color_modes: ['brightness'] } },
  { entity_id: 'light.bedroom', state: 'on', attributes: { friendly_name: '卧室灯', brightness: 200 } },
  { entity_id: 'switch.kettle', state: 'off', attributes: { friendly_name: '热水壶插座' } },
  { entity_id: 'climate.ac', state: 'cool', attributes: { friendly_name: '空调', temperature: 26, current_temperature: 29 } },
  { entity_id: 'sensor.temp', state: '23.5', attributes: { friendly_name: '室内温度计', unit_of_measurement: '°C' } },
  { entity_id: 'automation.night', state: 'on', attributes: { friendly_name: '夜间自动化' } },
];
const calls = [];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const json = (data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
  if (url.pathname === '/__calls') return json(calls);
  if (url.pathname === '/__reset') { calls.length = 0; return json({ ok: true }); }
  const auth = req.headers.authorization || '';
  if (auth !== `Bearer ${TOKEN}`) return json({ message: 'unauthorized' }, 401);
  if (url.pathname === '/api/config') return json({ location_name: 'E2E 肥鱼家', version: '2025.1.0' });
  if (url.pathname === '/api/states') return json(states);
  const svc = /^\/api\/services\/([a-z_]+)\/([a-z_]+)$/.exec(url.pathname);
  if (svc && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const data = JSON.parse(body || '{}');
      calls.push({ domain: svc[1], service: svc[2], data, ts: Date.now() });
      const st = states.find((s) => s.entity_id === data.entity_id);
      if (st) {
        if (svc[2] === 'turn_on') { st.state = 'on'; if (data.brightness_pct != null) st.attributes.brightness = Math.round(data.brightness_pct * 2.55); }
        if (svc[2] === 'turn_off') st.state = 'off';
        if (svc[2] === 'set_temperature') st.attributes.temperature = data.temperature;
      }
      json([]);
    });
    return;
  }
  json({ message: 'not found' }, 404);
});
server.listen(PORT, () => console.log(`HA mock on http://127.0.0.1:${PORT} (token ${TOKEN})`));
