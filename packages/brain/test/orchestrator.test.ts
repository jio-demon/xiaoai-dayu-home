import { afterEach, describe, expect, it } from 'vitest';
import type { AppConfig, AudioPayload } from '@xiaoai/protocol';
import { Orchestrator, type OrchEvent } from '../src/orchestrator';
import { InMemoryStore } from '../src/memory/store';
import type { ChatMessage, Providers } from '../src/providers/types';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function mockProviders(opts?: { reply?: string; slow?: boolean; extractJson?: string }): Providers {
  const reply = opts?.reply ?? '你好呀！今天过得怎么样？我很好。';
  return {
    chat: {
      async *stream(messages: ChatMessage[]): AsyncIterable<string> {
        const isExtract = messages[0]?.content.includes('记忆提取器');
        const text = isExtract ? (opts?.extractJson ?? '{"summary":"打了招呼","cards":[{"room":"hall","type":"fact","text":"用户打过招呼","importance":0.4}]}') : reply;
        for (const ch of text) {
          if (opts?.slow) await sleep(2);
          yield ch;
        }
      },
      async complete(messages: ChatMessage[]) {
        let text = '';
        for await (const ch of this.stream(messages)) text += ch;
        return { text, toolCalls: [] };
      },
    },
    asr: { async transcribe() { return '你好'; } },
    tts: { async synthesize(text): Promise<AudioPayload> { return { mime: 'audio/mpeg', data: 'QUJD', url: undefined }; } },
    embed: { async embed(texts) { return texts.map(() => [1, 0]); } },
  };
}

function setup(cfgPatch?: Partial<AppConfig>, opts?: { reply?: string; slow?: boolean }) {
  const store = new InMemoryStore({
    config: { llm: { id: 'deepseek', apiKey: 'sk-test' }, tts: { id: 'siliconflow', apiKey: 'sk-test' }, embedding: { id: 'siliconflow', apiKey: 'sk-test' }, ...cfgPatch },
  });
  const events: OrchEvent[] = [];
  const orch = new Orchestrator({
    providers: mockProviders(opts), store, emit: (e) => events.push(e),
    providerFactory: () => mockProviders(opts),
  });
  return { store, events, orch };
}

describe('Orchestrator', () => {
  it('完整对话流：thinking→speaking→speak→idle，落库两轮', async () => {
    const { store, events, orch } = setup();
    await orch.handleUserText('你好');
    const states = events.filter((e) => e.type === 'voice').map((e) => (e as any).state);
    expect(states[0]).toBe('thinking');
    expect(states).toContain('speaking');
    expect(states[states.length - 1]).toBe('idle');
    expect(events.filter((e) => e.type === 'speak').length).toBeGreaterThan(0);
    const sessions = await store.loadSessions();
    expect(sessions.length).toBe(1);
    expect(sessions[0].turns.map((t) => t.role)).toEqual(['user', 'assistant']);
    expect(sessions[0].turns[1].text).toContain('你好呀');
  });

  it('召回块注入 system 且命中强化', async () => {
    const { store, orch } = setup();
    await store.saveCards([{ id: 'c1', room: 'kitchen', type: 'promise', text: '周末一起看海', importance: 0.9, strength: 0.5, createdAt: 0, lastRecalledAt: null, recallCount: 0, pinned: true, sourceSessionIds: [], embedding: [1, 0] }]);
    let seenSystem = '';
    const providers = mockProviders();
    const orig = providers.chat.stream.bind(providers.chat);
    providers.chat.stream = (msgs, o) => { seenSystem = msgs[0].content; return orig(msgs, o); };
    const orch2 = new Orchestrator({ providers, store, emit: () => {}, providerFactory: () => providers });
    await orch2.handleUserText('周末干嘛');
    expect(seenSystem).toContain('周末一起看海');
    const cards = await store.loadCards();
    expect(cards[0].recallCount).toBe(1);
    expect(cards[0].strength).toBeCloseTo(0.65);
  });

  it('abort 打断后提前 idle', async () => {
    const { events, orch } = setup(undefined, { reply: '第一句。第二句。第三句。第四句。第五句。第六句。', slow: true });
    const p = orch.handleUserText('讲长一点');
    await sleep(30);
    orch.abort();
    await p;
    const states = events.filter((e) => e.type === 'voice').map((e) => (e as any).state);
    expect(states[states.length - 1]).toBe('idle');
    const speaks = events.filter((e) => e.type === 'speak');
    expect(speaks.length).toBeLessThan(6);
  });

  it('endSession 提取记忆卡片', async () => {
    const { store, events, orch } = setup();
    await orch.handleUserText('我下周去青岛');
    await orch.endSession();
    const cards = await store.loadCards();
    expect(cards.length).toBe(1);
    expect(cards[0].text).toBe('用户打过招呼');
    expect(cards[0].embedding).toEqual([1, 0]);
    const sessions = await store.loadSessions();
    expect(sessions[0].endedAt).not.toBeNull();
    expect(sessions[0].summary).toBe('打了招呼');
    expect(events.some((e) => e.type === 'memory' && e.op === 'upsert')).toBe(true);
  });

  it('无 TTS key 时只出文字不出音频', async () => {
    const { events, orch } = setup({ tts: { id: 'siliconflow', apiKey: '' } });
    await orch.handleUserText('你好');
    expect(events.filter((e) => e.type === 'speak').length).toBe(0);
    expect(events.some((e) => e.type === 'voice' && (e as any).state === 'speaking')).toBe(true);
  });

  it('夜间巩固每日守卫', async () => {
    const { store, orch } = setup();
    await store.saveCards([{ id: 'w', room: 'hall', type: 'fact', text: '弱记忆', importance: 0.2, strength: 0.05, createdAt: 0, lastRecalledAt: null, recallCount: 0, pinned: false, sourceSessionIds: [] }]);
    await orch.runNightlyConsolidation();
    expect((await store.loadCards())[0].archived).toBe(true);
    await orch.runNightlyConsolidation(); // 同日第二次应跳过（不报错即可）
  });

  it('say 直接播报', async () => {
    const { events, orch } = setup();
    await orch.say('摸头舒服吧');
    const speaks = events.filter((e) => e.type === 'speak');
    expect(speaks.length).toBe(1);
    expect((speaks[0] as any).text).toBe('摸头舒服吧');
  });

  it('applyRemoteMemory 增改删落库且不回环 emit', async () => {
    const { store, events, orch } = setup();
    const card = { id: 'r1', room: 'study' as const, type: 'preference' as const, text: '喜欢鲸鱼', importance: 0.6, strength: 0.5, createdAt: 0, lastRecalledAt: null, recallCount: 0, pinned: false, sourceSessionIds: [] };
    await orch.applyRemoteMemory('upsert', card);
    expect((await store.loadCards()).map((c) => c.id)).toEqual(['r1']);
    await orch.applyRemoteMemory('upsert', { ...card, text: '喜欢蓝发鲸鱼娘' });
    expect((await store.loadCards())[0].text).toBe('喜欢蓝发鲸鱼娘');
    await orch.applyRemoteMemory('delete', undefined, 'r1');
    expect((await store.loadCards()).length).toBe(0);
    expect(events.filter((e) => e.type === 'memory').length).toBe(0);
  });

  it('applyRemoteSession 整段 upsert 落库', async () => {
    const { store, orch } = setup();
    const sess = { id: 's9', startedAt: 0, endedAt: null, summary: null, turns: [{ role: 'user' as const, text: 'hi', ts: 0 }] };
    await orch.applyRemoteSession(sess);
    expect((await store.loadSessions()).map((s) => s.id)).toEqual(['s9']);
    await orch.applyRemoteSession({ ...sess, summary: '打过招呼' });
    expect((await store.loadSessions())[0].summary).toBe('打过招呼');
  });
});

describe('Orchestrator HA 工具循环', () => {
  const haCfg = { enabled: true, baseUrl: 'http://192.168.31.10:8123', apiKey: '{{SECRET_vl101060}}', entityIds: [] };

  function haStates() {
    return [
      { entity_id: 'light.living_room', state: 'on', attributes: { friendly_name: '客厅灯', brightness: 128 } },
      { entity_id: 'light.bedroom', state: 'off', attributes: { friendly_name: '卧室灯' } },
    ];
  }

  function stubFetch() {
    const calls: { url: string; body?: any }[] = [];
    const fetchMock = async (url: any, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const json = (d: any) => new Response(JSON.stringify(d), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (u.endsWith('/api/states')) return json(haStates());
      if (u.includes('/api/services/')) return json([]);
      return json({});
    };
    globalThis.fetch = fetchMock as any;
    return calls;
  }

  function toolCall(id: string, name: string, args: Record<string, any>) {
    return { id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } };
  }

  function haSetup(rounds: { text?: string; toolCalls?: any[] }[], opts?: { onComplete?: (messages: ChatMessage[], round: number, hasTools: boolean) => void }) {
    const base = setup({ homeAssistant: haCfg } as Partial<AppConfig>);
    const providers = mockProviders();
    const seen: ChatMessage[][] = [];
    let round = 0;
    providers.chat.complete = async (messages, o) => {
      seen.push(messages);
      opts?.onComplete?.(messages, round, !!o?.tools?.length);
      const r = rounds[Math.min(round, rounds.length - 1)];
      round++;
      return { text: r.text ?? '', toolCalls: r.toolCalls ?? [] };
    };
    const events: OrchEvent[] = [];
    const orch = new Orchestrator({ providers, store: base.store, emit: (e) => events.push(e), providerFactory: () => providers });
    return { ...base, orch, events, seen, providers };
  }

  const origFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = origFetch; });

  it('查设备→控制→口头确认：工具结果回喂，服务真实调用', async () => {
    const calls = stubFetch();
    const { orch, seen, events, store } = haSetup([
      { toolCalls: [toolCall('c1', 'ha_get_devices', { keyword: '卧室' })] },
      { text: '好嘞，这就开灯。', toolCalls: [toolCall('c2', 'ha_control', { entity_id: 'light.bedroom', action: 'turn_on' })] },
      { text: '卧室灯已经打开啦。' },
    ]);
    await orch.handleUserText('把卧室灯打开');
    expect(calls.some((c) => c.url.endsWith('/api/services/homeassistant/turn_on') && c.body?.entity_id === 'light.bedroom')).toBe(true);
    const lastConvo = seen[2];
    expect(lastConvo.some((m) => m.role === 'tool' && m.tool_call_id === 'c1' && m.content.includes('light.bedroom'))).toBe(true);
    expect(lastConvo.some((m) => m.role === 'assistant' && m.tool_calls?.length === 1)).toBe(true);
    expect(seen[0][0].content).toContain('ha_get_devices');
    const speaks = events.filter((e) => e.type === 'speak').map((e) => (e as any).text).join('');
    expect(speaks).toContain('这就开灯');
    expect(speaks).toContain('已经打开');
    const sessions = await store.loadSessions();
    expect(sessions[0].turns[1].text).toContain('卧室灯已经打开');
    const states = events.filter((e) => e.type === 'voice').map((e) => (e as any).state);
    expect(states[states.length - 1]).toBe('idle');
    expect(events.some((e) => e.type === 'voice' && (e as any).text === '正在操作设备…')).toBe(true);
  });

  it('3 轮上限后强制不带工具收口', async () => {
    stubFetch();
    const flags: boolean[] = [];
    const { orch, seen } = haSetup(
      [{ text: '', toolCalls: [toolCall('x', 'ha_get_devices', {})] }],
      { onComplete: (_m, _r, hasTools) => flags.push(hasTools) },
    );
    await orch.handleUserText('看看设备');
    expect(flags).toEqual([true, true, true, false]);
    expect(seen.length).toBe(4);
  });

  it('工具失败回喂 LLM，不中断对话', async () => {
    stubFetch();
    const { orch, seen, events } = haSetup([
      { toolCalls: [toolCall('c1', 'ha_control', { entity_id: 'automation.x', action: 'turn_off' })] },
      { text: '这个设备我不能碰哦。' },
    ]);
    await orch.handleUserText('关掉自动化');
    const toolMsg = seen[1].find((m) => m.role === 'tool')!;
    expect(toolMsg.content).toContain('拒绝');
    expect(events.some((e) => e.type === 'speak' && (e as any).text.includes('不能碰'))).toBe(true);
    expect(events.filter((e) => e.type === 'error').length).toBe(0);
  });

  it('HA 未启用时走原流式路径（不调 complete）', async () => {
    const base = setup();
    const providers = mockProviders();
    let completed = 0;
    providers.chat.complete = async () => { completed++; return { text: '不该被用到', toolCalls: [] }; };
    const orch = new Orchestrator({ providers, store: base.store, emit: () => {}, providerFactory: () => providers });
    await orch.handleUserText('你好');
    expect(completed).toBe(0);
  });

  it('abort 打断工具循环', async () => {
    stubFetch();
    const { orch, events } = haSetup([{ toolCalls: [toolCall('c1', 'ha_get_devices', {})] }]);
    const p = orch.handleUserText('开灯');
    await sleep(5);
    orch.abort();
    await p;
    const states = events.filter((e) => e.type === 'voice').map((e) => (e as any).state);
    expect(states[states.length - 1]).toBe('idle');
  });

  it('listHaEntities 返回可控域清单；未配置时抛错', async () => {
    stubFetch();
    const { orch } = haSetup([{ text: 'ok' }]);
    const list = await orch.listHaEntities();
    expect(list.map((e) => e.id).sort()).toEqual(['light.bedroom', 'light.living_room']);
    const plain = setup();
    await expect(plain.orch.listHaEntities()).rejects.toThrow(/未启用/);
  });
});

