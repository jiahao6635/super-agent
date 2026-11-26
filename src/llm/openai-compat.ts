import {
  TransientLLMError,
  type LLMChatRequest,
  type LLMChatResponse,
  type LLMProvider,
  type LLMToolCall,
} from './provider.js';

export interface OpenAICompatConfig {
  baseUrl: string;
  apiKey: string;
  defaultHeaders?: Record<string, string>;
  timeoutMs?: number;
}

interface WireMessage {
  role: string;
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

/**
 * OpenAI-compatible Chat Completions provider (works natively with DeepSeek API,
 * OpenAI, OpenRouter, vLLM, and Ollama).
 */
export class OpenAICompatibleProvider implements LLMProvider {
  readonly name = 'openai-compatible';
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly defaultHeaders: Record<string, string>;
  private readonly timeoutMs: number;

  constructor(config: OpenAICompatConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.defaultHeaders = config.defaultHeaders ?? {};
    this.timeoutMs = config.timeoutMs ?? 60_000;
  }

  async chat(request: LLMChatRequest): Promise<LLMChatResponse> {
    const wireMessages: WireMessage[] = request.messages.map((m) => {
      if (m.role === 'tool') {
        return {
          role: 'tool',
          content: m.content,
          tool_call_id: m.toolCallId,
        };
      }
      if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
        return {
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments),
            },
          })),
        };
      }
      return { role: m.role, content: m.content };
    });

    const body: Record<string, unknown> = {
      model: request.model,
      messages: wireMessages,
      temperature: request.temperature ?? 0.2,
    };

    if (request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
      body.tool_choice = 'auto';
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onExternalAbort = () => controller.abort();
    request.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
          ...this.defaultHeaders,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        if (res.status === 408 || res.status === 429 || res.status >= 500) {
          throw new TransientLLMError(
            `LLM provider HTTP ${res.status}: ${errBody.slice(0, 300)}`,
            res.status,
          );
        }
        throw new Error(`LLM provider HTTP ${res.status}: ${errBody.slice(0, 300)}`);
      }

      const data = (await res.json()) as {
        choices?: Array<{
          finish_reason?: string;
          message?: {
            content?: string | null;
            tool_calls?: Array<{
              id: string;
              function: { name: string; arguments: string };
            }>;
          };
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };

      const choice = data.choices?.[0];
      const msg = choice?.message;
      const toolCalls: LLMToolCall[] = (msg?.tool_calls ?? []).map((tc) => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
        } catch {
          parsed = { raw: tc.function.arguments };
        }
        return {
          id: tc.id,
          name: tc.function.name,
          arguments: parsed,
        };
      });

      return {
        content: msg?.content ?? '',
        toolCalls,
        finishReason:
          toolCalls.length > 0
            ? 'tool_calls'
            : choice?.finish_reason === 'length'
              ? 'length'
              : 'stop',
        usage: data.usage
          ? {
              promptTokens: data.usage.prompt_tokens ?? 0,
              completionTokens: data.usage.completion_tokens ?? 0,
            }
          : undefined,
      };
    } catch (err: unknown) {
      if (err instanceof TransientLLMError) throw err;
      if (err instanceof Error && err.name === 'AbortError' && !request.signal?.aborted) {
        throw new TransientLLMError(`LLM request timed out after ${this.timeoutMs}ms`, 408);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onExternalAbort);
    }
  }
}
