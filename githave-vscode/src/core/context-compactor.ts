import { LLMAdapter, ChatMessage } from './llm-adapter';
import type { ToolHandler } from './tool-registry';
import { log } from '../utils/logger';

/** 保留最近 N 个 tool 消息不压缩 */
const KEEP_RECENT = 3;

/** Token 阈值（粗略估算），超过此值触发 auto_compact */
const TOKEN_THRESHOLD = 50000;

/**
 * ContextCompactor — 三层上下文压缩 (S06)
 *
 * 核心理念: "上下文总会满，要有办法腾地方"
 *
 * Layer 1 (micro_compact):  每轮静默执行，旧 tool 结果 → 占位符
 * Layer 2 (auto_compact):   token > 阈值时自动触发，LLM 摘要 → 替换
 * Layer 3 (manual compact): 模型主动调用 compact 工具
 */
export class ContextCompactor {
    private llm: LLMAdapter;

    constructor(llm: LLMAdapter) {
        this.llm = llm;
    }

    /**
     * 估算消息列表的 token 数
     * 粗略规则：每 4 字符约 1 token（中文约 2 字符 1 token，取折中）
     */
    estimateTokens(messages: ChatMessage[]): number {
        let total = 0;
        for (const msg of messages) {
            total += (msg.content?.length || 0);
            if (msg.tool_calls) {
                total += JSON.stringify(msg.tool_calls).length;
            }
        }
        return Math.ceil(total / 3);
    }

    /**
     * Layer 1: micro_compact — 每轮静默执行
     *
     * 替换 KEEP_RECENT 之前的 tool 消息内容为占位符。
     * 用户和模型都感知不到。
     */
    microCompact(messages: ChatMessage[]): void {
        // 找出所有 tool 角色的消息索引
        const toolIndices: number[] = [];
        for (let i = 0; i < messages.length; i++) {
            if (messages[i].role === 'tool') {
                toolIndices.push(i);
            }
        }

        // 保留最近 KEEP_RECENT 个，压缩之前的
        if (toolIndices.length <= KEEP_RECENT) {
            return;
        }

        const toCompress = toolIndices.slice(0, -KEEP_RECENT);
        let compressedCount = 0;

        for (const idx of toCompress) {
            const msg = messages[idx];
            if (msg.content && msg.content.length > 200) {
                const toolName = msg.name || 'tool';
                const originalLen = msg.content.length;
                msg.content = `[Previous: used ${toolName}, ${originalLen} chars]`;
                compressedCount++;
            }
        }

        if (compressedCount > 0) {
            log(`[Compactor] 🗜️ micro_compact: 压缩了 ${compressedCount} 个旧 tool 结果`);
        }
    }

    /**
     * Layer 2: auto_compact — token 超阈值时自动触发
     *
     * 1. 用 LLM 摘要整个对话
     * 2. 替换所有消息为 [摘要 + 应答] 两条消息
     *
     * 信息是有损压缩，但摘要由 LLM 自己做（最知道什么重要）。
     */
    async autoCompact(messages: ChatMessage[]): Promise<ChatMessage[]> {
        log(`[Compactor] 🔴 auto_compact 触发 (估算 token: ${this.estimateTokens(messages)})`);

        // 构建摘要请求
        const conversationDump = messages
            .map(m => `[${m.role}]${m.name ? ` (${m.name})` : ''}: ${(m.content || '').substring(0, 2000)}`)
            .join('\n---\n');

        const summaryPrompt = `请摘要以下对话，保留关键信息以便继续工作。包含：
1. 已完成的工作
2. 当前任务状态
3. 关键发现
4. 待完成的步骤

对话内容:
${conversationDump.substring(0, 80000)}`;

        try {
            const summaryMsg = await this.llm.chat([
                { role: 'user', content: summaryPrompt },
            ]);

            const summary = summaryMsg.content || '(摘要生成失败)';
            log(`[Compactor] ✅ auto_compact 完成, 摘要长度: ${summary.length}`);

            // 替换所有消息为压缩后的两条
            return [
                { role: 'user', content: `[上下文已压缩]\n\n${summary}` },
                { role: 'assistant', content: '明白，我已了解之前的工作进展。请继续。' },
            ];
        } catch (err) {
            log(`[Compactor] ⚠️ auto_compact 失败: ${err instanceof Error ? err.message : String(err)}`);
            // 失败时返回原始消息（不压缩）
            return messages;
        }
    }

    /**
     * 检查是否需要 auto_compact
     */
    shouldAutoCompact(messages: ChatMessage[]): boolean {
        const tokens = this.estimateTokens(messages);
        if (tokens > TOKEN_THRESHOLD) {
            log(`[Compactor] ⚠️ token 估算 ${tokens} > ${TOKEN_THRESHOLD}, 需要 auto_compact`);
            return true;
        }
        return false;
    }
}

/**
 * 创建 compact 工具 handler — Layer 3: 手动压缩 (S06)
 *
 * 模型可以在感知到上下文过长时主动调用此工具。
 */
export function createCompactHandler(
    compactor: ContextCompactor,
    getMessages: () => ChatMessage[],
    setMessages: (msgs: ChatMessage[]) => void,
): ToolHandler {
    return {
        name: 'compact',
        definition: {
            type: 'function',
            function: {
                name: 'compact',
                description: '压缩当前对话上下文。当你感觉上下文过长或信息过多时调用此工具，会将之前的对话摘要为简短版本。',
                parameters: {
                    type: 'object',
                    properties: {},
                },
            },
        },
        execute: async (_args) => {
            log('[Compactor] 📦 Layer 3: 手动 compact 被调用');
            const messages = getMessages();
            const compressed = await compactor.autoCompact(messages);
            setMessages(compressed);
            return '上下文已压缩。之前的详细对话已被摘要替代。';
        },
    };
}
