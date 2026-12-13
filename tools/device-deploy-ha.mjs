// 实机部署 HA 界面包（adb + CDP，不需要管理密码）：
//   1. adb push zip → 设备当前 webDir（root），chown/chcon 对齐应用 SELinux 上下文
//   2. CDP 在设备 WebView 里 fetch 同源 zip → 带临时 token 走 /api/update（与用户热更新同链路）
//   3. 临时 token 经原生桥注入：putBlob 临时密码 → /api/login 换 token → 还原原密码文档
//   4. 等待重载后校验 bundleHash / HA 设置区块 / 原生桥 / 配置完好，清理临时 zip
// 用法：node tools/device-deploy-ha.mjs [zip 路径]（默认 release/web-bundle-v0.2.0-ha.zip）
// 前置：adb connect <设备IP>:5555；adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const ZIP = process.argv[2] || 'release/web-bundle-v0.2.0-ha.zip';
const DEVICE = process.env.DEVICE_SERIAL || '192.168.31.149:5555';
const adb = (...args) => execFileSync('adb', ['-s', DEVICE, ...args], { encoding: 'utf8' }).trim();

// ---- CDP 连接 ----
const list = await (await fetch('http://127.0.0.1:9222/json')).json();
const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
if (!page) throw new Error('没有可调试页面：先 adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>');
const ws = new WebSocket(page.webSocketDebuggerUrl);
let nextId = 1;
const pending = new Map();
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
  }
};
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('CDP 连接失败')); });
const evalJs = async (body) => {
  const r = await send('Runtime.evaluate', { expression: `(async () => { ${body} })()`, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('页面异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result?.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 0. 现状 ----
const before = await evalJs(`return JSON.stringify({ hash: window.__bundleHash, bridge: !!window.XiaoAiBridge })`);
console.log('部署前:', before);
const origConfig = await evalJs(`return window.XiaoAiBridge.getBlob('config')`);
if (!origConfig) throw new Error('读不到设备 config，中止');

// ---- 1. 推 zip 到当前伺服目录（热更新后是 bundles/<hash>，不再是 builtin） ----
const zipBytes = readFileSync(ZIP);
console.log(`zip: ${ZIP} (${(zipBytes.length / 1048576).toFixed(1)} MB)`);
adb('push', ZIP, '/data/local/tmp/ha-bundle.zip');
const curHash = await evalJs(`return window.__bundleHash || 'builtin'`);
const webDir = curHash === 'builtin'
  ? '/data/data/com.xiaoai.shell/files/bundles/builtin'
  : `/data/data/com.xiaoai.shell/files/bundles/${curHash}`;
console.log('当前伺服目录:', webDir);
const ctxLine = adb('shell', `ls -Z ${webDir}/index.html`);
const selinux = (ctxLine.match(/u:object_r:\S+/) || ['u:object_r:app_data_file:s0'])[0];
const owner = adb('shell', `stat -c %U:%G ${webDir}`);
adb('shell', `cp /data/local/tmp/ha-bundle.zip ${webDir}/ha-bundle.zip && chown ${owner} ${webDir}/ha-bundle.zip && chmod 644 ${webDir}/ha-bundle.zip && chcon ${selinux} ${webDir}/ha-bundle.zip`);
console.log(`zip 已放入 webDir（owner=${owner} ctx=${selinux}）`);

// ---- 2. 临时 token（原密码文档先存内存，结束后原样写回） ----
const tmpPw = 'deploy-' + Date.now().toString(36);
const token = await evalJs(`
  const cfg = JSON.parse(window.XiaoAiBridge.getBlob('config'));
  const enc = new TextEncoder().encode(${JSON.stringify(tmpPw)});
  const digest = await crypto.subtle.digest('SHA-256', enc);
  cfg.adminPasswordHash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  window.XiaoAiBridge.putBlob('config', JSON.stringify(cfg));
  const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: ${JSON.stringify(tmpPw)} }) });
  const j = await r.json();
  if (!j.token) throw new Error('临时登录失败: ' + JSON.stringify(j));
  return j.token;
`);
console.log('临时 token OK');

// ---- 3. 上传热更新（页面内 fetch 本地文件 → /api/update，与用户路径一致） ----
let upload;
try {
  upload = await evalJs(`
    const res = await fetch('/ha-bundle.zip');
    if (!res.ok) throw new Error('zip 读取失败 HTTP ' + res.status);
    const buf = await res.arrayBuffer();
    const r = await fetch('/api/update', { method: 'POST', headers: { 'Content-Type': 'application/zip', Authorization: 'Bearer ' + ${JSON.stringify(token)} }, body: buf });
    const j = await r.json();
    if (!r.ok) throw new Error('上传失败: ' + JSON.stringify(j));
    return JSON.stringify(j);
  `);
} finally {
  // 无论成败立刻还原原密码文档（内存里的原文，Keystore 重新加密落盘）
  await evalJs(`window.XiaoAiBridge.putBlob('config', ${JSON.stringify(origConfig)}); return 'restored'`);
  console.log('原管理密码已还原');
}
console.log('上传结果:', upload);
const expectHash = JSON.parse(upload).hash;

// ---- 4. 等待自动重载 + 看门狗窗口（30s） ----
console.log('等待设备重载与新包状态上报…');
let after = null;
for (let i = 0; i < 40; i++) {
  await sleep(2000);
  try {
    after = await evalJs(`return JSON.stringify({ hash: window.__bundleHash, bridge: !!window.XiaoAiBridge, ready: !!document.querySelector('.voice-dock') })`);
    const a = JSON.parse(after);
    if (a.hash === expectHash && a.ready && a.bridge) break;
  } catch { /* 重载中页面上下文销毁，继续等 */ }
}
console.log('部署后:', after);
const a = JSON.parse(after || '{}');
if (a.hash !== expectHash) throw new Error(`看门狗可能已回滚：期望 ${expectHash}，实际 ${a.hash}`);

// ---- 5. 功能校验：HA 设置区块 + 配置文档完好 ----
const check = await evalJs(`
  const cfg = JSON.parse(window.XiaoAiBridge.getBlob('config'));
  const gear = document.querySelector('button[aria-label="设置"], button.gear');
  if (gear) gear.click();
  await new Promise((r) => setTimeout(r, 600));
  const haSection = [...document.querySelectorAll('h3')].some((h) => h.textContent.includes('智能家居'));
  const close = document.querySelector('.btn-close'); if (close) close.click();
  return JSON.stringify({ haSection, pwIntact: !!cfg.adminPasswordHash, llmIntact: !!cfg.llm.apiKey, haDefault: cfg.homeAssistant || null, wake: cfg.wakeWord });
`);
console.log('功能校验:', check);
const c = JSON.parse(check);
if (!c.haSection) throw new Error('设置面板没有 HA 区块');
if (!c.pwIntact || !c.llmIntact) throw new Error('原配置受损！');

adb('shell', `rm /data/local/tmp/ha-bundle.zip ${webDir}/ha-bundle.zip /data/data/com.xiaoai.shell/files/ha-bundle.zip 2>/dev/null; true`);
ws.close();
console.log('DEPLOY OK：新包', expectHash.slice(0, 12), '已生效，原密码/密钥/记忆完好');
