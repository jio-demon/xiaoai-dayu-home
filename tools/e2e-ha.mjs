// E2E：Home Assistant 接入全链路（PC 模拟 + HA 模拟器，不需要真实 HA/LLM key）。
// 前置：npm run dev（5173）+ node tools/ha-mock-server.mjs 18123。
// 覆盖：设置保存/掩码 → 连通测试 → haList 白名单拉取勾选 → 掩码令牌不覆盖真实值。
import { chromium } from 'playwright-core';

const EXE = process.env.CHROME_PATH || 'C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1210/chrome-win64/chrome.exe';
const BASE = 'http://localhost:5173';
const HA = 'http://127.0.0.1:18123';
const TOKEN = 'e2e-ha-token-abcdef123456';

const browser = await chromium.launch({ executablePath: EXE, headless: true });
const ctx = await browser.newContext();
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('[console.error]', m.text().slice(0, 200)); });

// 1. 设备页初始化（PC 模拟）
await page.goto(BASE + '/#/device');
await page.waitForSelector('.voice-dock', { timeout: 20000 });
console.log('device page OK');

// 2. 设备端设置面板：HA 区块存在，填地址+令牌并保存，连通测试
await page.click('button[aria-label="设置"]');
await page.waitForSelector('h3:has-text("智能家居 Home Assistant")');
const haSection = page.locator('section', { has: page.locator('h3:has-text("智能家居 Home Assistant")') });
await haSection.locator('input[type="checkbox"]').check();
await haSection.locator('input[placeholder*="HA 地址"]').fill(HA);
await haSection.locator('input[type="password"]').fill(TOKEN);
await haSection.locator('button:has-text("保存 HA 设置")').click();
await haSection.locator('button:has-text("连通测试")').click();
await haSection.locator('.conn-ok, .conn-fail').waitFor({ timeout: 15000 });
const devTest = await haSection.locator('.conn-ok, .conn-fail').first().innerText();
console.log('device HA test:', devTest);
if (!/✓/.test(devTest)) throw new Error('device HA test failed: ' + devTest);
await page.screenshot({ path: 'docs/preview-ha-device-settings.png' });
await page.click('button[aria-label="关闭"]');

// 3. 管理页：首次设密码 → 模型与 API → HA 卡片回显掩码
const admin = await ctx.newPage();
await admin.goto(BASE + '/#/admin');
await admin.waitForSelector('input[placeholder*="新密码"]', { timeout: 20000 });
await admin.fill('input[placeholder*="新密码"]', 'test1234');
await admin.fill('input[placeholder="再输入一次"]', 'test1234');
await admin.click('button:has-text("设置并进入")');
await admin.waitForSelector('text=状态与控制', { timeout: 20000 });
await admin.click('text=模型与 API');
const haCard = admin.locator('section.card', { hasText: '智能家居 Home Assistant' });
await haCard.waitFor();
const urlVal = await haCard.locator('input[placeholder*="192.168"]').inputValue();
const tokVal = await haCard.locator('input[type="password"]').inputValue();
console.log('admin HA echo:', urlVal, tokVal);
if (urlVal !== HA) throw new Error('HA url not synced to admin');
if (!tokVal.includes('****')) throw new Error('HA token should be masked in admin, got: ' + tokVal);
const enabled = await haCard.locator('input[type="checkbox"]').first().isChecked();
if (!enabled) throw new Error('HA enabled flag not synced');

// 4. 管理页连通测试（PC 模拟自动取本地真实令牌）
await haCard.locator('button:has-text("连通测试")').click();
await haCard.locator('.conn-ok, .conn-fail').waitFor({ timeout: 15000 });
const adminTest = await haCard.locator('.conn-ok, .conn-fail').innerText();
console.log('admin HA test:', adminTest);
if (!/✓/.test(adminTest)) throw new Error('admin HA test failed: ' + adminTest);

// 5. 拉取设备列表（haList 命令 → 设备页 → haEntities 回传）→ 勾选白名单
await haCard.locator('button:has-text("拉取设备列表")').click();
await haCard.locator('.ha-entity-list').waitFor({ timeout: 20000 });
const rows = await haCard.locator('.ha-entity').count();
console.log('ha entities:', rows);
if (rows !== 4) throw new Error('expect 4 controllable entities, got ' + rows);
// 白名单勾选前截一张实体列表清晰图
await haCard.locator('.ha-entity-list').screenshot({ path: 'docs/preview-ha-entity-list.png' });
await haCard.locator('.ha-entity', { hasText: '客厅灯' }).locator('input').check();
await haCard.locator('.ha-entity', { hasText: '空调' }).locator('input').check();
await admin.locator('button:has-text("保存全部改动")').click();
await admin.waitForSelector('text=已保存并同步到设备', { timeout: 15000 });
console.log('whitelist saved');
await admin.screenshot({ path: 'docs/preview-ha-admin-config.png', fullPage: true });

// 6. 设备页确认白名单落库 + 掩码令牌未覆盖真实值（localStorage 检查）
await page.waitForTimeout(800);
const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('xiaoai:blob:config')).homeAssistant);
console.log('stored HA:', JSON.stringify(stored));
if (stored.apiKey !== TOKEN) throw new Error('masked patch overwrote real token!');
if (JSON.stringify(stored.entityIds) !== JSON.stringify(['light.living_room', 'climate.ac'])) throw new Error('whitelist mismatch: ' + JSON.stringify(stored.entityIds));

// 7. HA 模拟器确认连通测试真实到达（401 拒绝路径也验证一下）
const bad = await fetch(HA + '/api/states', { headers: { Authorization: 'Bearer wrong' } });
if (bad.status !== 401) throw new Error('mock should reject wrong token');

await browser.close();
console.log('ALL HA E2E CHECKS PASSED');
