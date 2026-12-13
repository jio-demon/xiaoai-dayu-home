import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HomeAssistantConfig } from '@xiaoai/protocol';
import { HaClient, buildHaTools, haConfigured, testHomeAssistant } from '../src/ha';

const CFG: HomeAssistantConfig = { enabled: true, baseUrl: 'http://192.168.31.10:8123/', apiKey: 'ha-token-abcdef123456', entityIds: [] };

function state(id: string, st: string, attrs: Record<string, any> = {}) {
  return { entity_id: id, state: st, attributes: { friendly_name: id.split('.')[1], ...attrs } };
}

const STATES = [
  state('light.living_room', 'on', { friendly_name: '客厅灯', brightness: 128 }),
  state('light.bedroom', 'off', { friendly_name: '卧室灯' }),
  state('switch.fan_plug', 'on', { friendly_name: '风扇插座' }),
  state('climate.bedroom_ac', 'cool', { friendly_name: '卧室空调', temperature: 26, current_temperature: 29 }),
  state('cover.curtain', 'open', { friendly_name: '窗帘', current_position: 80 }),
  state('sensor.temp', '23.5', { friendly_name: '温度计', unit_of_measurement: '°C' }),
  state('binary_sensor.door', 'off', { friendly_name: '门磁' }),
  state('light.broken', 'unavailable', { friendly_name: '坏灯' }),
  state('automation.night', 'on', { friendly_name: '夜间自动化' }),
  state('scene.movie', 'scening', { friendly_name: '观影模式' }),
  state('button.toilet_flush', '2026-12-13T18:25:13.508200+00:00', { friendly_name: '马桶冲水' }),
  state('input_button.doorbell', '2026-12-13T10:00:00+00:00', { friendly_name: '门铃' }),
];

interface FetchCall { url: string; init: RequestInit }

function stubHaFetch(opts?: { states?: any[]; serviceResponse?: (url: string, body: any) => any }) {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn(async (url: any, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, init: init ?? {} });
    const json = (data: any, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
    if (u.endsWith('/api/config')) return json({ location_name: '肥鱼家', version: '2025.1.0' });
    if (u.endsWith('/api/states')) return json(opts?.states ?? STATES);
    if (u.includes('/api/services/')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const data = opts?.serviceResponse ? opts.serviceResponse(u, body) : [];
      if (data instanceof Error) return json({ message: data.message }, 400);
      return json(data ?? []);
    }
    return json({ message: 'not found' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('haConfigured', () => {
  it('启用+地址+真实令牌才算配置完成', () => {
    expect(haConfigured(CFG)).toBe(true);
    expect(haConfigured({ ...CFG, enabled: false })).toBe(false);
    expect(haConfigured({ ...CFG, baseUrl: '' })).toBe(false);
    expect(haConfigured({ ...CFG, apiKey: '' })).toBe(false);
    expect(haConfigured({ ...CFG, apiKey: 'eyJ0****abcd' })).toBe(false);
    expect(haConfigured(undefined)).toBe(false);
  });
});

describe('HaClient.listDevices', () => {
  it('只列可读域在线实体，带关键属性', async () => {
    stubHaFetch();
    const out = await new HaClient(CFG).listDevices();
    expect(out).toContain('light.living_room|客厅灯|on 亮度50%');
    expect(out).toContain('sensor.temp|温度计|23.5°C');
    expect(out).toContain('climate.bedroom_ac|卧室空调|cool 当前29° 设定26°');
    expect(out).not.toContain('light.broken');
    expect(out).not.toContain('automation.night');
  });
  it('domain/keyword 筛选', async () => {
    stubHaFetch();
    const client = new HaClient(CFG);
    expect(await client.listDevices('light')).not.toContain('sensor.temp');
    const kw = await client.listDevices(undefined, '卧室');
    expect(kw).toContain('light.bedroom');
    expect(kw).toContain('climate.bedroom_ac');
    expect(kw).not.toContain('light.living_room');
  });
  it('白名单模式：可控域只列白名单内实体，只读域不受限', async () => {
    stubHaFetch();
    const client = new HaClient({ ...CFG, entityIds: ['light.living_room'] });
    const out = await client.listDevices();
    expect(out).toContain('light.living_room');
    expect(out).not.toContain('light.bedroom');
    expect(out).not.toContain('switch.fan_plug');
    expect(out).toContain('sensor.temp');
  });
  it('超过 50 条截断并提示', async () => {
    const many = Array.from({ length: 60 }, (_, i) => state(`light.l${i}`, 'on'));
    stubHaFetch({ states: many });
    const out = await new HaClient(CFG).listDevices();
    expect(out).toContain('共 60 个，仅列前 50');
    expect(out.split('\n').length).toBe(51);
  });
  it('10 秒内命中缓存，不重复请求', async () => {
    const { calls } = stubHaFetch();
    const client = new HaClient(CFG);
    await client.listDevices();
    await client.listDevices();
    expect(calls.filter((c) => c.url.endsWith('/api/states')).length).toBe(1);
  });
});

describe('HaClient.control', () => {
  it('turn_on 映射 homeassistant.turn_on 并回读状态', async () => {
    const { calls } = stubHaFetch();
    const out = await new HaClient(CFG).control({ entity_id: 'light.bedroom', action: 'turn_on' });
    const svc = calls.find((c) => c.url.includes('/api/services/'))!;
    expect(svc.url).toBe('http://192.168.31.10:8123/api/services/homeassistant/turn_on');
    expect(JSON.parse(String(svc.init.body))).toEqual({ entity_id: 'light.bedroom' });
    expect((svc.init.headers as Record<string, string>).Authorization).toBe('Bearer ha-token-abcdef123456');
    expect(out).toContain('已执行 turn_on');
    expect(out).toContain('light.bedroom');
  });
  it('set_brightness 钳制 0-100 → brightness_pct', async () => {
    const { calls } = stubHaFetch();
    await new HaClient(CFG).control({ entity_id: 'light.living_room', action: 'set_brightness', value: 150 });
    const svc = calls.find((c) => c.url.includes('/api/services/'))!;
    expect(svc.url).toContain('/api/services/light/turn_on');
    expect(JSON.parse(String(svc.init.body)).brightness_pct).toBe(100);
  });
  it('set_temperature 钳制 5-35；set_hvac_mode 校验枚举', async () => {
    const { calls } = stubHaFetch();
    const client = new HaClient(CFG);
    await client.control({ entity_id: 'climate.bedroom_ac', action: 'set_temperature', value: 99 });
    const svc = calls.find((c) => c.url.includes('/api/services/'))!;
    expect(svc.url).toContain('/api/services/climate/set_temperature');
    expect(JSON.parse(String(svc.init.body)).temperature).toBe(35);
    const bad = await client.control({ entity_id: 'climate.bedroom_ac', action: 'set_hvac_mode', value: 'turbo' });
    expect(bad).toContain('拒绝');
    const ok = await client.control({ entity_id: 'climate.bedroom_ac', action: 'set_hvac_mode', value: 'cool' });
    expect(ok).toContain('已执行');
  });
  it('越权防线：非可控域 / 白名单外 / 未知 action / 域不匹配', async () => {
    const { calls } = stubHaFetch();
    const client = new HaClient({ ...CFG, entityIds: ['light.living_room'] });
    expect(await client.control({ entity_id: 'automation.night', action: 'turn_off' })).toContain('拒绝');
    expect(await client.control({ entity_id: 'light.bedroom', action: 'turn_on' })).toContain('白名单');
    expect(await client.control({ entity_id: 'light.living_room', action: 'explode' })).toContain('拒绝');
    expect(await client.control({ entity_id: 'light.living_room', action: 'set_temperature', value: 20 })).toContain('拒绝');
    expect(await client.control({ entity_id: 'scene.movie', action: 'activate' })).toContain('白名单');
    expect(calls.some((c) => c.url.includes('/api/services/'))).toBe(false);
  });
  it('缺少 value / 非法 entity_id 拒绝', async () => {
    stubHaFetch();
    const client = new HaClient(CFG);
    expect(await client.control({ entity_id: 'light.living_room', action: 'set_brightness' })).toContain('拒绝');
    expect(await client.control({ entity_id: 'living_room', action: 'turn_on' })).toContain('拒绝');
  });
  it('设备离线时明确提示', async () => {
    stubHaFetch();
    const out = await new HaClient(CFG).control({ entity_id: 'light.broken', action: 'turn_on' });
    expect(out).toContain('离线');
  });
  it('press 按钮：button/input_button 域各自服务，瞬时动作不误报离线', async () => {
    const { calls } = stubHaFetch();
    const client = new HaClient(CFG);
    const out = await client.control({ entity_id: 'button.toilet_flush', action: 'press' });
    const svc = calls.find((c) => c.url.includes('/api/services/'))!;
    expect(svc.url).toContain('/api/services/button/press');
    expect(out).toContain('瞬时动作已触发');
    expect(out).not.toContain('离线');
    const out2 = await client.control({ entity_id: 'input_button.doorbell', action: 'press' });
    const svc2 = calls.filter((c) => c.url.includes('/api/services/')).pop()!;
    expect(svc2.url).toContain('/api/services/input_button/press');
    expect(out2).toContain('已执行 press');
  });
  it('press 不适用于灯；turn_on 不适用于按钮', async () => {
    stubHaFetch();
    const client = new HaClient(CFG);
    expect(await client.control({ entity_id: 'light.bedroom', action: 'press' })).toContain('拒绝');
    expect(await client.control({ entity_id: 'button.toilet_flush', action: 'turn_on' })).toContain('拒绝');
  });
  it('按钮实体出现在设备列表与白名单候选中', async () => {
    stubHaFetch();
    const client = new HaClient(CFG);
    expect(await client.listDevices()).toContain('button.toilet_flush|马桶冲水');
    const list = await client.listControllable();
    expect(list.some((e) => e.id === 'button.toilet_flush')).toBe(true);
    expect(list.some((e) => e.id === 'input_button.doorbell')).toBe(true);
  });
  it('服务返回 4xx 时错误抛给上层', async () => {
    stubHaFetch({ serviceResponse: () => new Error('bad entity') });
    await expect(new HaClient(CFG).control({ entity_id: 'light.bedroom', action: 'turn_on' })).rejects.toThrow(/HTTP 400/);
  });
});

describe('HaClient.runTool', () => {
  it('非法 JSON / 未知工具 / 网络错误都回字符串', async () => {
    stubHaFetch();
    const client = new HaClient(CFG);
    expect(await client.runTool('ha_control', '{oops')).toContain('JSON');
    expect(await client.runTool('ha_magic', '{}')).toContain('未知工具');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Failed to fetch'); }));
    expect(await client.runTool('ha_get_devices', '{}')).toContain('HA 请求失败');
  });
  it('abort 时不执行', async () => {
    const { calls } = stubHaFetch();
    const out = await new HaClient(CFG).runTool('ha_get_devices', '{}', { abort: () => true });
    expect(out).toContain('打断');
    expect(calls.length).toBe(0);
  });
  it('工具定义与 runTool 名称一致', () => {
    const names = buildHaTools().map((t) => t.function.name);
    expect(names).toEqual(['ha_get_devices', 'ha_control']);
  });
});

describe('testHomeAssistant', () => {
  it('成功时报位置与可控实体数', async () => {
    stubHaFetch();
    const r = await testHomeAssistant(CFG);
    expect(r.ok).toBe(true);
    expect(r.detail).toContain('肥鱼家');
    expect(r.detail).toContain('可控设备 9 个');
  });
  it('缺地址/令牌/掩码令牌分别给出指引', async () => {
    expect((await testHomeAssistant({ ...CFG, baseUrl: '' })).detail).toContain('HA 地址');
    expect((await testHomeAssistant({ ...CFG, apiKey: '' })).detail).toContain('长期访问令牌');
    expect((await testHomeAssistant({ ...CFG, apiKey: 'eyJ0****cdef' })).detail).toContain('掩码');
  });
  it('401 → 令牌无效提示', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('unauthorized', { status: 401 })));
    const r = await testHomeAssistant(CFG);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('401');
  });
});
