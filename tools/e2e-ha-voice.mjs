// E2E：HA 语音对话全链路（PC 模拟 + HA/LLM/ASR 模拟器）。
// 前置：npm run dev（5173）+ node tools/ha-mock-server.mjs 18123 + node tools/llm-mock-server.mjs 18000。
// 链路：点麦克风（假音频）→ ASR mock 返回「把客厅灯打开」→ LLM mock 两轮 function-calling
//       → HaClient 真实调用 HA mock 服务 → 口语确认字幕。验证白名单/掩码/工具循环端到端。
import { chromium } from 'playwright-core';

const EXE = process.env.CHROME_PATH || 'C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1259/chrome-win64/chrome.exe';
const BASE = 'http://localhost:5173';
const HA = 'http://127.0.0.1:18123';
const LLM_ORIGIN = 'http://127.0.0.1:18000';
const LLM = LLM_ORIGIN + '/v1';
const TOKEN = 'e2e-ha-token-abcdef123456';

await fetch(HA + '/__reset');
await fetch(LLM_ORIGIN + '/__reset');

const browser = await chromium.launch({
  executablePath: EXE, headless: true,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
const ctx = await browser.newContext({ permissions: ['microphone'] });
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('[console.error]', m.text().slice(0, 200)); });

// ASR 走本地 mock：拦截云端 transcriptions 请求返回固定文本（其余请求放行）
await page.route('**/audio/transcriptions', (route) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: '把客厅灯打开' }) }));

await page.goto(BASE + '/#/device');
await page.waitForSelector('.voice-dock', { timeout: 20000 });

// 配置：LLM 指向 mock（OpenAI 兼容），HA 指向 mock，白名单只留客厅灯；无 TTS key（只出字幕）
// 首次启动 config 可能尚未落盘：BlobStore.loadConfig 会与 DEFAULT_CONFIG 深合并，预置部分字段即可。
await page.evaluate(({ ha, llm, token }) => {
  const cfg = JSON.parse(localStorage.getItem('xiaoai:blob:config') || '{}');
  cfg.llm = { id: 'deepseek', apiKey: 'sk-e2e-mock', baseUrl: llm, model: 'deepseek-chat' };
  cfg.asr = { id: 'siliconflow', apiKey: 'sk-e2e-mock', model: 'FunAudioLLM/SenseVoiceSmall' };
  cfg.homeAssistant = { enabled: true, baseUrl: ha, apiKey: token, entityIds: ['light.living_room'] };
  localStorage.setItem('xiaoai:blob:config', JSON.stringify(cfg));
}, { ha: HA, llm: LLM, token: TOKEN });
await page.reload();
await page.waitForSelector('.voice-dock', { timeout: 20000 });

// 点麦克风开始录音 → 再点一次收尾（假音频触发 VAD/强制收尾）
await page.locator('button.voice-ring').click();
await page.waitForTimeout(1200);
await page.locator('button.voice-ring').click();

// 等待最终确认字幕（LLM 第 2 轮收口文本）
await page.waitForSelector('text=客厅灯已经打开啦', { timeout: 30000 });
console.log('final subtitle OK');
await page.screenshot({ path: 'docs/preview-ha-voice-control.png' });

// HA mock：真实收到 turn_on 且 entity 正确
const haCalls = await (await fetch(HA + '/__calls')).json();
console.log('HA service calls:', JSON.stringify(haCalls));
if (!haCalls.some((c) => c.service === 'turn_on' && c.data.entity_id === 'light.living_room')) {
  throw new Error('HA mock did not receive turn_on for light.living_room');
}

// LLM mock：两轮请求，第 1 轮带 tools，第 2 轮带 tool 结果（含 HA 回读状态）
const llmCalls = await (await fetch(LLM_ORIGIN + '/__calls')).json();
console.log('LLM rounds:', llmCalls.length, 'round1 tools:', JSON.stringify(llmCalls[0]?.tools));
if (llmCalls.length < 2) throw new Error('expected 2 LLM rounds');
if (!llmCalls[0].tools?.includes('ha_control')) throw new Error('round 1 missing tools');
const toolMsg = llmCalls[1].messages.find((m) => m.role === 'tool');
if (!toolMsg || !toolMsg.content.includes('light.living_room')) throw new Error('round 2 missing tool result');
if (!llmCalls[0].messages[0].content.includes('ha_get_devices')) throw new Error('system prompt missing HA guidance');

// 会话落库：assistant 回复包含确认文本
const sessions = await page.evaluate(() => JSON.parse(localStorage.getItem('xiaoai:blob:sessions') || '[]'));
const last = sessions[sessions.length - 1];
console.log('session turns:', last?.turns?.map((t) => t.role + ':' + t.text.slice(0, 20)));
if (!last?.turns?.some((t) => t.role === 'assistant' && t.text.includes('客厅灯已经打开'))) throw new Error('assistant turn not persisted');

await browser.close();
console.log('ALL HA VOICE E2E CHECKS PASSED');
