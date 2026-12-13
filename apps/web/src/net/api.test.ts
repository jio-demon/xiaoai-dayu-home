import { DEFAULT_CONFIG, type AppConfig } from '@xiaoai/protocol';
import { maskConfig, stripMasked } from './api';

describe('stripMasked / maskConfig', () => {
  it('掩码 key 被视为未修改而丢弃', () => {
    const patch: Partial<AppConfig> = { llm: { id: 'deepseek', apiKey: 'sk-1****abcd', model: 'deepseek-chat' }, persona: '新角色' };
    const out = stripMasked(patch);
    expect(out.llm?.apiKey).toBeUndefined();
    expect(out.llm?.model).toBe('deepseek-chat');
    expect(out.persona).toBe('新角色');
  });
  it('真实新 key 保留', () => {
    const out = stripMasked({ tts: { id: 'siliconflow', apiKey: 'sk-brand-new' } });
    expect(out.tts?.apiKey).toBe('sk-brand-new');
  });
  it('maskConfig 四个 provider 全部掩码', () => {
    const cfg: AppConfig = { ...DEFAULT_CONFIG, llm: { id: 'deepseek', apiKey: 'sk-1234567890abcdef' } };
    const m = maskConfig(cfg);
    expect(m.llm.apiKey).toBe('sk-1****cdef');
    expect(m.asr.apiKey).toBe('');
  });
  it('homeAssistant 令牌掩码且其余字段保留', () => {
    const cfg: AppConfig = { ...DEFAULT_CONFIG, homeAssistant: { enabled: true, baseUrl: 'http://192.168.31.10:8123', apiKey: 'ha-long-token-1234567890', entityIds: ['light.bedroom'] } };
    const m = maskConfig(cfg);
    expect(m.homeAssistant.apiKey).toBe('ha-l****7890');
    expect(m.homeAssistant.enabled).toBe(true);
    expect(m.homeAssistant.entityIds).toEqual(['light.bedroom']);
  });
  it('homeAssistant 掩码令牌补丁被丢弃，其余字段保留', () => {
    const cfg: AppConfig = { ...DEFAULT_CONFIG, homeAssistant: { enabled: true, baseUrl: 'http://192.168.31.10:8123', apiKey: 'ha-long-token-1234567890', entityIds: [] } };
    const out = stripMasked({ homeAssistant: maskConfig(cfg).homeAssistant });
    expect(out.homeAssistant?.apiKey).toBeUndefined();
    expect(out.homeAssistant?.enabled).toBe(true);
    expect(out.homeAssistant?.baseUrl).toBe('http://192.168.31.10:8123');
  });
});
