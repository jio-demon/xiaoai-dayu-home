// 生成 HA 功能文档截图（PC 模拟 + HA/LLM 模拟器，无需真实 HA/LLM key）。
// 用法：先 `npm run dev` + `node tools/ha-mock-server.mjs 18123` + `node tools/llm-mock-server.mjs 18000`，
//       再 `node tools/docs-screenshots-ha.mjs`；产物在 docs/screenshots/ha-*.png。
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';

const EXE = process.env.CHROME_PATH || 'C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1259/chrome-win64/chrome.exe';
const BASE = process.env.BASE_URL || 'http://localhost:5173';
const HA = 'http://127.0.0.1:18123';
const LLM_ORIGIN = 'http://127.0.0.1:18000';
const TOKEN = 'e2e-ha-token-abcdef123456';
const PW = 'demo1234';
const OUT = path.resolve('docs/screenshots');
fs.mkdirSync(OUT, { recursive: true });

await fetch(HA + '/__reset');
await fetch(LLM_ORIGIN + '/__reset');

const browser = await chromium.launch({
  executablePath: EXE, headless: true,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, permissions: ['microphone'] });
const shot = async (page, name) => { await page.screenshot({ path: path.join(OUT, name) }); console.log('shot', name); };

// ---------- 设备页：HA 设置区块 ----------
const dev = await ctx.newPage();
await dev.goto(`${BASE}/#/device`);
await dev.waitForSelector('.voice-dock', { timeout: 30000 });
await dev.waitForTimeout(4000);
await dev.click('button.gear');
await dev.waitForSelector('.settings-panel');
const haSec = dev.locator('section', { has: dev.locator('h3:has-text("智能家居 Home Assistant")') });
await haSec.locator('input[type="checkbox"]').check();
await haSec.locator('input[placeholder*="HA 地址"]').fill(HA);
await haSec.locator('input[type="password"]').fill(TOKEN);
await haSec.locator('button:has-text("保存 HA 设置")').click();
await haSec.locator('button:has-text("连通测试")').click();
await haSec.locator('.conn-ok').waitFor({ timeout: 15000 });
await dev.evaluate(() => { [...document.querySelectorAll('h3')].find((h) => h.textContent.includes('智能家居'))?.scrollIntoView({ block: 'start' }); });
await dev.waitForTimeout(400);
await shot(dev, 'ha-device-settings.png');
// 管理密码（后续管理页登录用）
await dev.fill('input[placeholder="新密码（≥4位）"]', PW);
await dev.click('.settings-body button.btn:has-text("设置密码")');
await dev.waitForSelector('.pw-msg');
await dev.click('.btn-close');

// ---------- 管理页：HA 卡片 + 白名单 ----------
const admin = await ctx.newPage();
await admin.goto(`${BASE}/#/admin`);
await admin.waitForSelector('.login-card', { timeout: 20000 });
await admin.fill('input[type=password]', PW);
await admin.click('button.btn-primary');
await admin.waitForSelector('.admin-nav', { timeout: 20000 });
await admin.click('text=模型与 API');
const haCard = admin.locator('section.card', { hasText: '智能家居 Home Assistant' });
await haCard.waitFor();
await haCard.locator('button:has-text("连通测试")').click();
await haCard.locator('.conn-ok').waitFor({ timeout: 15000 });
await haCard.scrollIntoViewIfNeeded();
await admin.waitForTimeout(300);
await shot(admin, 'ha-admin-card.png');
await haCard.locator('button:has-text("拉取设备列表")').click();
await haCard.locator('.ha-entity-list').waitFor({ timeout: 20000 });
await haCard.locator('.ha-entity', { hasText: '客厅灯' }).locator('input').check();
await haCard.locator('.ha-entity', { hasText: '空调' }).locator('input').check();
await haCard.scrollIntoViewIfNeeded();
await admin.waitForTimeout(300);
await shot(admin, 'ha-admin-whitelist.png');
await admin.locator('button:has-text("保存全部改动")').click();
await admin.waitForSelector('text=已保存并同步到设备', { timeout: 15000 });
await admin.close();

// ---------- 语音控制：ASR mock + LLM 工具循环 → 确认字幕 ----------
await dev.route('**/audio/transcriptions', (route) =>
  route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: '把客厅灯打开' }) }));
// LLM 指向 mock（白名单已保存，直接改 localStorage 后重载）
await dev.evaluate(({ llm }) => {
  const cfg = JSON.parse(localStorage.getItem('xiaoai:blob:config'));
  cfg.llm = { id: 'deepseek', apiKey: 'sk-e2e-mock', baseUrl: llm, model: 'deepseek-chat' };
  cfg.asr = { id: 'siliconflow', apiKey: 'sk-e2e-mock', model: 'FunAudioLLM/SenseVoiceSmall' };
  localStorage.setItem('xiaoai:blob:config', JSON.stringify(cfg));
}, { llm: LLM_ORIGIN + '/v1' });
await dev.reload();
await dev.waitForSelector('.voice-dock', { timeout: 30000 });
await dev.waitForTimeout(3000);
await dev.locator('button.voice-ring').click();
await dev.waitForTimeout(1200);
await dev.locator('button.voice-ring').click();
await dev.waitForSelector('text=客厅灯已经打开啦', { timeout: 30000 });
await dev.waitForTimeout(300);
await shot(dev, 'ha-voice-control.png');

// 校验 HA mock 真实收到服务调用
const calls = await (await fetch(HA + '/__calls')).json();
if (!calls.some((c) => c.service === 'turn_on' && c.data.entity_id === 'light.living_room')) throw new Error('HA mock 未收到 turn_on');
console.log('HA service calls verified:', calls.length);

await browser.close();
console.log('HA SCREENSHOTS DONE');
