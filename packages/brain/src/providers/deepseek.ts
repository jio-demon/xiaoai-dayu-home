import type { ProviderConfig } from '@xiaoai/protocol';
import type { ChatMessage, ChatProvider, ChatTurn, ToolCall, ToolDef } from './types';

/** DeepSeek 官方 OpenAI 兼容 SSE 流式 chat。 */
export class DeepSeekChat implements ChatProvider {
  constructor(private cfg: ProviderConfig) {}
  async complete(messages: ChatMessage[], opts?: { temperature?: number; tools?: ToolDef[] }): Promise<ChatTurn> {
    const base = (this.cfg.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
    const body: Record<string, any> = { model: this.cfg.model || 'deepseek-chat', messages, stream: false, temperature: opts?.temperature ?? 0.8 };
    if (opts?.tools?.length) body.tools = opts.tools;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    try {
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.cfg.apiKey}` },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`DeepSeek HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const j = await res.json();
      const msg = j.choices?.[0]?.message ?? {};
      const toolCalls: ToolCall[] = (Array.isArray(msg.tool_calls) ? msg.tool_calls : [])
        .filter((t: any) => t?.function?.name)
        .map((t: any, i: number) => ({
          id: String(t.id ?? `call_${i}`), type: 'function' as const,
          function: { name: String(t.function.name), arguments: String(t.function.arguments ?? '{}') },
        }));
      return { text: String(msg.content ?? ''), toolCalls };
    } finally { clearTimeout(timer); }
  }
  async *stream(messages: ChatMessage[], opts?: { temperature?: number }): AsyncIterable<string> {
    const base = (this.cfg.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.cfg.apiKey}` },
      body: JSON.stringify({ model: this.cfg.model || 'deepseek-chat', messages, stream: true, temperature: opts?.temperature ?? 0.8 }),
    });
    if (!res.ok || !res.body) throw new Error(`DeepSeek HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') return;
        try {
          const j = JSON.parse(payload);
          const d = j.choices?.[0]?.delta?.content;
          if (d) yield d as string;
        } catch { /* 忽略不完整行 */ }
      }
    }
  }
}
