import type { AppConfig, AudioPayload } from '@xiaoai/protocol';

export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export interface ToolDef { type: 'function'; function: { name: string; description: string; parameters: Record<string, any> } }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ChatTurn { text: string; toolCalls: ToolCall[] }

export interface ChatProvider {
  stream(messages: ChatMessage[], opts?: { temperature?: number }): AsyncIterable<string>;
  /** 非流式单轮（HA function-calling 工具循环用）。 */
  complete(messages: ChatMessage[], opts?: { temperature?: number; tools?: ToolDef[] }): Promise<ChatTurn>;
}
export interface AsrProvider { transcribe(pcm16kBase64: string): Promise<string> }
export interface TtsProvider { synthesize(text: string, voice: string, speed: number): Promise<AudioPayload> }
export interface EmbedProvider { embed(texts: string[]): Promise<number[][]> }

export interface Providers { chat: ChatProvider; asr: AsrProvider; tts: TtsProvider; embed: EmbedProvider }

export function hasKey(cfg: { apiKey: string }): boolean { return !!cfg.apiKey && !cfg.apiKey.includes('****'); }

export type { AppConfig };
