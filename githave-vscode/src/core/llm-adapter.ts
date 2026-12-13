import { getLLMConfig, readCredential } from '../utils/config';
import { log } from '../utils/logger';

export interface ChatMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string;
    tool_calls?: ToolCall[];
    tool_call_id?: string;
    name?: string;
}

export interface ToolCall {
    id: string;
    type: 'function';
    function: {
        name: string;
        arguments: string;
    };
}

export interface ToolDefinition {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
    };
}

export interface StreamChunk {
    choices: {
        delta: {
            content?: string;
            tool_calls?: ToolCall[];
        };
        finish_reason: string | null;
    }[];
}

/**
 * LLM Adapter — 支持多模型后端（OpenAI 兼容协议）
 */
export class LLMAdapter {

    /**
     * 流式发送消息，返回 AsyncGenerator
     */
    async *streamChat(
        messages: ChatMessage[],
        tools?: ToolDefinition[],
        abortSignal?: AbortSignal
    ): AsyncGenerator<string | ToolCall[], void, unknown> {
        const config = getLLMConfig();
        const url = config.apiEndpoint.replace(/\/+$/, '') + '/chat/completions';
        const apiKey = await readCredential('llm');
        if (!apiKey && !['ollama','custom'].includes(config.provider)) {
            throw new Error('请先使用「GitHave AI 设置模型密钥」命令配置当前服务。');
        }

        const body: Record<string, unknown> = {
            model: config.model,
            messages,
            stream: true,
            max_tokens: config.maxTokens,
        };
        if (tools && tools.length > 0) {
            body.tools = tools;
            body.tool_choice = 'auto';
        }

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}),
            },
            body: JSON.stringify(body),
            redirect: 'error',
            signal: abortSignal ? AbortSignal.any([abortSignal, AbortSignal.timeout(180000)]) : AbortSignal.timeout(180000),
        });

        if (!response.ok) {
            throw new Error('模型服务请求失败，HTTP ' + response.status);
        }

        const reader = response.body?.getReader();
        if (!reader) {
            throw new Error('Response body is empty');
        }

        const decoder = new TextDecoder();
        let buffer = '';
        const pendingToolCalls: ToolCall[] = [];

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done && !buffer) { break; }

                buffer += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';

                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed || trimmed === 'data: [DONE]') { continue; }
                    if (!trimmed.startsWith('data:')) { continue; }

                    try {
                        const chunk: StreamChunk = JSON.parse(trimmed.slice(5).trim());
                        const choice = chunk.choices?.[0];
                        if (!choice) { continue; }

                        if (choice.delta?.content) {
                            yield choice.delta.content;
                        }

                        if (choice.delta?.tool_calls) {
                            for (const tc of choice.delta.tool_calls) {
                                // 用 index 匹配碎片（兼容 Ollama 等不传 id 的模型）
                                const idx = (tc as unknown as { index?: number }).index;
                                if (idx !== undefined && idx < pendingToolCalls.length) {
                                    // 追加参数片段
                                    if (tc.function?.arguments) {
                                        pendingToolCalls[idx].function.arguments += tc.function.arguments;
                                    }
                                    if (tc.function?.name && !pendingToolCalls[idx].function.name) {
                                        pendingToolCalls[idx].function.name = tc.function.name;
                                    }
                                } else if (tc.id) {
                                    // 首次出现，新建条目
                                    pendingToolCalls.push({
                                        id: tc.id,
                                        type: 'function',
                                        function: {
                                            name: tc.function?.name || '',
                                            arguments: tc.function?.arguments || '',
                                        }
                                    });
                                } else {
                                    // 兜底：没 id 也没 index，尝试追加到最后一个
                                    const last = pendingToolCalls[pendingToolCalls.length - 1];
                                    if (last && tc.function?.arguments) {
                                        last.function.arguments += tc.function.arguments;
                                    }
                                }
                            }
                        }

                        if (choice.finish_reason === 'tool_calls' && pendingToolCalls.length > 0) {
                            log(`[LLM] tool_calls 完成, ${pendingToolCalls.length} 个工具调用`);
                            yield [...pendingToolCalls];
                            pendingToolCalls.length = 0;
                        }
                        // DashScope/某些模型用 'stop' 作为 finish_reason
                        if (choice.finish_reason === 'stop' && pendingToolCalls.length > 0) {
                            log(`[LLM] finish_reason=stop 但有 pending tool_calls, 强制 yield`);
                            yield [...pendingToolCalls];
                            pendingToolCalls.length = 0;
                        }
                    } catch {
                        // skip malformed JSON chunks
                    }
                }
            }
        } finally {
            reader.releaseLock();
        }

        // If there are remaining tool calls that didn't finish cleanly
        if (pendingToolCalls.length > 0) {
            yield [...pendingToolCalls];
        }
    }

    /**
     * 非流式调用（用于简短查询）
     */
    async chat(messages: ChatMessage[], tools?: ToolDefinition[]): Promise<ChatMessage> {
        const config = getLLMConfig();
        const url = config.apiEndpoint.replace(/\/+$/, '') + '/chat/completions';
        const apiKey = await readCredential('llm');
        if (!apiKey && !['ollama','custom'].includes(config.provider)) {
            throw new Error('请先使用「GitHave AI 设置模型密钥」命令配置当前服务。');
        }

        const body: Record<string, unknown> = {
            model: config.model,
            messages,
            max_tokens: config.maxTokens,
        };
        if (tools && tools.length > 0) {
            body.tools = tools;
            body.tool_choice = 'auto';
        }

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}),
            },
            body: JSON.stringify(body),
            redirect: 'error',
            signal: AbortSignal.timeout(90000),
        });

        if (!response.ok) {
            throw new Error('模型服务请求失败，HTTP ' + response.status);
        }

        const result = await response.json() as {
            choices: { message: ChatMessage }[];
        };
        return result.choices[0].message;
    }
}
