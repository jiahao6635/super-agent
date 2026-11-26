export type LLMRole = 'system' | 'user' | 'assistant' | 'tool';

export interface LLMToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LLMMessage {
  role: LLMRole;
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: LLMToolCall[];
}

export interface LLMToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LLMChatRequest {
  model: string;
  roleHint: 'router' | 'worker';
  messages: LLMMessage[];
  tools: LLMToolDefinition[];
  temperature?: number;
  signal?: AbortSignal;
}

export interface LLMChatResponse {
  content: string;
  toolCalls: LLMToolCall[];
  finishReason: 'stop' | 'tool_calls' | 'length';
  usage?: {
    promptTokens: number;
    completionTokens: number;
  };
}

export interface LLMProvider {
  readonly name: string;
  chat(request: LLMChatRequest): Promise<LLMChatResponse>;
}

/**
 * Raised on retryable provider or network failures (HTTP 408, 429, 5xx,
 * connection refused/reset/timeout). WorkerExecutor retries these up to 3 times
 * with exponential backoff before failing a Ticket.
 */
export class TransientLLMError extends Error {
  readonly statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = 'TransientLLMError';
    this.statusCode = statusCode;
  }
}

export function isTransientError(err: unknown): boolean {
  if (err instanceof TransientLLMError) return true;
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout') ||
    msg.includes('fetch failed') ||
    msg.includes('socket hang up') ||
    msg.includes('429') ||
    msg.includes('502') ||
    msg.includes('503') ||
    msg.includes('504')
  );
}
