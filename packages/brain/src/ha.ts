import { HA_CONTROL_DOMAINS, HA_READ_DOMAINS, type HaEntityInfo, type HomeAssistantConfig } from '@xiaoai/protocol';
import { fetchJson } from './util';
import type { ToolDef } from './providers/types';

/** HA REST 客户端：GET /api/states 查询 + POST /api/services 控制，令牌只走 Authorization 头。 */

const LIST_LIMIT = 50;
const CACHE_MS = 10_000;
const TIMEOUT_MS = 8000;
const OFFLINE = new Set(['unavailable', 'unknown']);

interface HaState { entity_id: string; state: string; attributes: Record<string, any>; last_changed?: string }

export interface HaControlCall { entity_id: string; action: string; value?: number | string }
export interface HaToolContext { abort?: () => boolean }

/** action → HA 服务映射；allowedDomains 限定可用域，value 语义见 buildHaTools。 */
const ACTIONS: Record<string, { domain: string; service: string; domains?: string[]; value?: 'pct' | 'temp' | 'hvac' | 'speed' | 'position' }> = {
  turn_on: { domain: 'homeassistant', service: 'turn_on', domains: ['light', 'switch', 'fan', 'media_player', 'scene', 'script'] },
  turn_off: { domain: 'homeassistant', service: 'turn_off', domains: ['light', 'switch', 'fan', 'media_player'] },
  toggle: { domain: 'homeassistant', service: 'toggle', domains: ['light', 'switch', 'fan', 'media_player'] },
  press: { domain: 'button', service: 'press', domains: ['button', 'input_button'] },
  set_brightness: { domain: 'light', service: 'turn_on', domains: ['light'], value: 'pct' },
  set_temperature: { domain: 'climate', service: 'set_temperature', domains: ['climate'], value: 'temp' },
  set_hvac_mode: { domain: 'climate', service: 'set_hvac_mode', domains: ['climate'], value: 'hvac' },
  set_speed_pct: { domain: 'fan', service: 'set_percentage', domains: ['fan'], value: 'speed' },
  open_cover: { domain: 'cover', service: 'open_cover', domains: ['cover'] },
  close_cover: { domain: 'cover', service: 'close_cover', domains: ['cover'] },
  stop_cover: { domain: 'cover', service: 'stop_cover', domains: ['cover'] },
  set_cover_position: { domain: 'cover', service: 'set_cover_position', domains: ['cover'], value: 'position' },
  activate: { domain: 'scene', service: 'turn_on', domains: ['scene'] },
};

const HVAC_MODES = new Set(['off', 'heat', 'cool', 'heat_cool', 'auto', 'dry', 'fan_only']);

export function haConfigured(cfg: HomeAssistantConfig | undefined | null): cfg is HomeAssistantConfig {
  return !!cfg && cfg.enabled && !!cfg.baseUrl && !!cfg.apiKey && !cfg.apiKey.includes('****');
}

function base(cfg: HomeAssistantConfig): string {
  return cfg.baseUrl.trim().replace(/\/+$/, '');
}

function headers(cfg: HomeAssistantConfig): Record<string, string> {
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` };
}

export class HaClient {
  private cache: { at: number; states: HaState[] } | null = null;
  constructor(private cfg: HomeAssistantConfig) {}

  async ping(): Promise<{ name: string; version: string }> {
    // /api/config 与 /api/ 同为发现端点，但新版 HA（2026.x）前者更稳；旧版两者都可用
    const j = await fetchJson(base(this.cfg) + '/api/config', { headers: headers(this.cfg) }, TIMEOUT_MS);
    return { name: j.location_name || 'Home Assistant', version: j.version || '' };
  }

  async states(force = false): Promise<HaState[]> {
    if (!force && this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache.states;
    const j = await fetchJson(base(this.cfg) + '/api/states', { headers: headers(this.cfg) }, TIMEOUT_MS);
    if (!Array.isArray(j)) throw new Error('HA /api/states 返回格式异常');
    this.cache = { at: Date.now(), states: j as HaState[] };
    return this.cache.states;
  }

  /** 管理页白名单候选：全部可控域实体（含离线，便于勾选）。 */
  async listControllable(): Promise<HaEntityInfo[]> {
    const all = await this.states(true);
    return all
      .filter((s) => HA_CONTROL_DOMAINS.includes(s.entity_id.split('.')[0]))
      .map((s) => ({ id: s.entity_id, name: String(s.attributes?.friendly_name ?? s.entity_id), domain: s.entity_id.split('.')[0], state: s.state }))
      .sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name, 'zh-CN'));
  }

  private allowedEntities(states: HaState[], domains: readonly string[]): HaState[] {
    const white = new Set(this.cfg.entityIds ?? []);
    return states.filter((s) => {
      const domain = s.entity_id.split('.')[0];
      if (!domains.includes(domain)) return false;
      if (domains === HA_CONTROL_DOMAINS && white.size > 0 && !white.has(s.entity_id)) return false;
      return true;
    });
  }

  /** 紧凑设备行：entity_id|名称|状态|关键属性。查询含只读域；离线实体过滤。 */
  async listDevices(domain?: string, keyword?: string): Promise<string> {
    const all = await this.states();
    const domains = domain && HA_READ_DOMAINS.includes(domain) ? [domain] : HA_READ_DOMAINS;
    const white = new Set(this.cfg.entityIds ?? []);
    const kw = (keyword ?? '').trim().toLowerCase();
    let list = all.filter((s) => {
      const d = s.entity_id.split('.')[0];
      if (!domains.includes(d) || OFFLINE.has(s.state)) return false;
      // 白名单模式下可控域只列白名单内实体，避免 LLM 选中后控制被拒来回空转
      if (white.size > 0 && HA_CONTROL_DOMAINS.includes(d) && !white.has(s.entity_id)) return false;
      return true;
    });
    if (kw) list = list.filter((s) => s.entity_id.toLowerCase().includes(kw) || String(s.attributes?.friendly_name ?? '').toLowerCase().includes(kw));
    const total = list.length;
    list = list.slice(0, LIST_LIMIT);
    if (!list.length) return '没有找到匹配的在线设备（可用 domain/keyword 换个筛法）';
    const lines = list.map((s) => `${s.entity_id}|${s.attributes?.friendly_name ?? ''}|${formatState(s)}`);
    return lines.join('\n') + (total > LIST_LIMIT ? `\n（共 ${total} 个，仅列前 ${LIST_LIMIT}，请用 domain/keyword 缩小范围）` : '');
  }

  /** 控制入口：域 + 白名单 + action 三重校验在代码层强制，越权直接拒绝。 */
  async control(call: HaControlCall): Promise<string> {
    const id = String(call.entity_id ?? '').trim();
    const domain = id.split('.')[0];
    if (!id.includes('.') || !HA_CONTROL_DOMAINS.includes(domain)) return `拒绝：${id || '(空)'} 不在可控域（${HA_CONTROL_DOMAINS.join('/')}）`;
    const white = this.cfg.entityIds ?? [];
    if (white.length > 0 && !white.includes(id)) return `拒绝：${id} 不在用户设置的控制白名单内`;
    const act = ACTIONS[String(call.action ?? '')];
    if (!act) return `拒绝：未知 action「${call.action}」`;
    if (act.domains && !act.domains.includes(domain)) return `拒绝：${domain} 不支持 ${call.action}`;

    const data: Record<string, any> = { entity_id: id };
    if (act.value === 'pct' || act.value === 'speed' || act.value === 'position') {
      const pct = Number(call.value);
      if (!isFinite(pct)) return `拒绝：${call.action} 需要 0-100 的数值 value`;
      const clamped = Math.round(Math.max(0, Math.min(100, pct)));
      if (act.value === 'pct') data.brightness_pct = clamped;
      else if (act.value === 'speed') data.percentage = clamped;
      else data.position = clamped;
    } else if (act.value === 'temp') {
      const temp = Number(call.value);
      if (!isFinite(temp)) return `拒绝：${call.action} 需要数值 value`;
      data.temperature = Math.max(5, Math.min(35, temp));
    } else if (act.value === 'hvac') {
      const mode = String(call.value ?? '');
      if (!HVAC_MODES.has(mode)) return `拒绝：hvac 模式需为 ${[...HVAC_MODES].join('/')}`;
      data.hvac_mode = mode;
    }

    // button/input_button 的 press 服务挂在各自域下（homeassistant.press 不存在）
    const svcDomain = act.service === 'press' ? domain : act.domain;
    await fetchJson(`${base(this.cfg)}/api/services/${svcDomain}/${act.service}`, {
      method: 'POST', headers: headers(this.cfg), body: JSON.stringify(data),
    }, TIMEOUT_MS);
    // 回读确认：服务调用成功不代表设备已到位，给 LLM 最新状态自行判断
    // 按钮/场景/脚本是瞬时动作：state 为时间戳或无意义，回读只用于确认存在，不报「离线」
    const transient = domain === 'button' || domain === 'input_button' || domain === 'scene' || domain === 'script';
    const after = await this.states(true).catch(() => null);
    const st = after?.find((s) => s.entity_id === id);
    if (!st) return `已执行 ${call.action}，但未能回读 ${id} 的最新状态`;
    if (!transient && OFFLINE.has(st.state)) return `已发送 ${call.action}，但 ${id} 当前离线（${st.state}），请提醒用户检查设备`;
    if (transient) return `已执行 ${call.action}（${st.attributes?.friendly_name ?? id}），瞬时动作已触发`;
    return `已执行 ${call.action}，${id} 当前：${formatState(st)}`;
  }

  /** 供编排器执行工具调用；结果一律为字符串（错误也回给 LLM 口头解释）。 */
  async runTool(name: string, argsJson: string, ctx?: HaToolContext): Promise<string> {
    if (ctx?.abort?.()) return '（已打断）';
    let args: any = {};
    try { args = argsJson ? JSON.parse(argsJson) : {}; } catch { return '拒绝：工具参数不是合法 JSON'; }
    try {
      if (name === 'ha_get_devices') return await this.listDevices(args.domain, args.keyword);
      if (name === 'ha_control') return await this.control(args as HaControlCall);
      return `未知工具 ${name}`;
    } catch (e) {
      return `HA 请求失败：${(e as Error).message || e}`;
    }
  }
}

function formatState(s: HaState): string {
  const a = s.attributes ?? {};
  const parts: string[] = [s.state];
  if (a.unit_of_measurement) parts[0] += String(a.unit_of_measurement);
  if (typeof a.brightness === 'number') parts.push(`亮度${Math.round((a.brightness / 255) * 100)}%`);
  if (typeof a.percentage === 'number' && a.percentage > 0) parts.push(`风速${a.percentage}%`);
  if (typeof a.current_temperature === 'number') parts.push(`当前${a.current_temperature}°`);
  if (typeof a.temperature === 'number') parts.push(`设定${a.temperature}°`);
  if (typeof a.current_position === 'number') parts.push(`开度${a.current_position}%`);
  return parts.join(' ');
}

/** LLM function-calling 工具定义（与 HaClient.runTool 一一对应）。 */
export function buildHaTools(): ToolDef[] {
  return [
    {
      type: 'function',
      function: {
        name: 'ha_get_devices',
        description: '查询 Home Assistant 家中设备的实时状态。控制设备前先用它找到 entity_id；用户问温度/灯开没开等状态也用它。',
        parameters: {
          type: 'object',
          properties: {
            domain: { type: 'string', description: `可选，按域筛选：${HA_READ_DOMAINS.join('/')}` },
            keyword: { type: 'string', description: '可选，按名称或 entity_id 关键词筛选，如「客厅」「bedroom」' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ha_control',
        description: '控制一个 Home Assistant 设备。entity_id 必须来自 ha_get_devices 的结果，不要编造。',
        parameters: {
          type: 'object',
          properties: {
            entity_id: { type: 'string', description: '如 light.living_room' },
            action: { type: 'string', description: '动作：turn_on/turn_off/toggle（灯/开关/风扇/媒体）、press（按钮类 button/input_button，如冲水/门铃/重启）、set_brightness（灯，value=0-100）、set_temperature（空调，value=5-35℃）、set_hvac_mode（空调，value=off/heat/cool/auto/dry/fan_only）、set_speed_pct（风扇，value=0-100）、open_cover/close_cover/stop_cover/set_cover_position（窗帘，position value=0-100）、activate（场景）' },
            value: { description: '数值或模式字符串，语义见 action 说明；开关类动作不需要' },
          },
          required: ['entity_id', 'action'],
        },
      },
    },
  ];
}

/** HA 连通测试（设置页「连通测试」按钮）。 */
export async function testHomeAssistant(cfg: HomeAssistantConfig): Promise<{ ok: boolean; ms: number; detail: string }> {
  const t0 = Date.now();
  const done = (ok: boolean, detail: string) => ({ ok, ms: Date.now() - t0, detail });
  if (!cfg.baseUrl) return done(false, '未填写 HA 地址（如 http://192.168.31.10:8123）');
  if (!cfg.apiKey) return done(false, '未填写长期访问令牌（HA 个人资料页底部创建）');
  if (cfg.apiKey.includes('****')) return done(false, '令牌为掩码：请重新粘贴完整令牌再测试');
  try {
    const client = new HaClient(cfg);
    const info = await client.ping();
    const entities = await client.listControllable();
    return done(true, `已连接 ${info.name}${info.version ? `（HA ${info.version}）` : ''}，可控设备 ${entities.length} 个`);
  } catch (e) {
    const msg = (e as Error)?.message || String(e);
    if (/failed to fetch|networkerror|load failed/i.test(msg)) {
      return done(false, '网络请求失败：检查地址是否为音响可达的局域网 IP:8123（不支持 .local 域名）；PC 模拟需走 npm run dev 的 /cloud-proxy 代理');
    }
    if (/abort/i.test(msg)) return done(false, '请求超时（8 秒）：检查 HA 地址与网络');
    if (/HTTP 401/.test(msg)) return done(false, '令牌无效（401）：请在 HA 个人资料页重新创建长期访问令牌');
    return done(false, msg.slice(0, 240));
  }
}
