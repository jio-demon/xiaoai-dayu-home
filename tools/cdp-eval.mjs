// 极简 CDP 客户端：对实机 WebView（adb forward tcp:9222）执行 JS 并取回结果。
// 用法：node tools/cdp-eval.mjs "<js 表达式>"  或  node tools/cdp-eval.mjs --file <js 文件>
// 依赖 Node ≥ 22 的全局 WebSocket；Chrome 61 老协议只发 Runtime.evaluate。
import { readFileSync } from 'node:fs';

const expr = process.argv[2] === '--file' ? readFileSync(process.argv[3], 'utf8') : process.argv[2];
if (!expr) { console.error('usage: node tools/cdp-eval.mjs "<expr>" | --file <path>'); process.exit(2); }

const list = await (await fetch('http://127.0.0.1:9222/json')).json();
const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
if (!page) { console.error('no debuggable page'); process.exit(1); }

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
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('ws connect failed')); });

// Chrome 61 对非 Promise 结果 + awaitPromise 会报错：统一包成 async IIFE；
// 表达式或语句块均可（return 语句直接写）
const wrapped = `(async () => { ${/^\s*[{]/.test(expr) || /\breturn\b/.test(expr) ? expr : `return (${expr});`} })()`;
const r = await send('Runtime.evaluate', { expression: wrapped, returnByValue: true, awaitPromise: true });
if (r.exceptionDetails) {
  console.error('PAGE EXCEPTION:', JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  process.exit(1);
}
console.log(JSON.stringify(r.result?.value ?? null, null, 2));
ws.close();
