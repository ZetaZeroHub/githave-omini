import { LLMAdapter, ChatMessage } from './llm-adapter';
import { ToolRegistry } from './tool-registry';
import type { ToolHandler } from './tool-registry';
import { log, logError } from '../utils/logger';

/**
 * 子 Agent 安全上限（比主循环 15 轮更紧凑）
 */
const MAX_SUBAGENT_ROUNDS = 10;

/**
 * 子 Agent 系统提示
 */
const SUBAGENT_SYSTEM = `你是一个专注型子智能体。你的任务是完成指定的子任务并返回简洁的结果摘要。
不要偏离指定任务。完成后直接输出结果，不需要过多解释过程。`;

/**
 * runSubAgent — 在隔离上下文中执行子任务 (S04)
 *
 * 核心理念: 子任务用独立 messages[]，不污染主对话。
 * 子 Agent 可能跑了 10+ 次工具调用，但父 Agent 只收到一段摘要。
 *
 * @param prompt 子任务描述
 * @param llm LLM 适配器（与父 Agent 共享）
 * @param parentRegistry 父 Agent 的工具注册表
 * @returns 子 Agent 的最终文本摘要
 */
export async function runSubAgent(
    prompt: string,
    llm: LLMAdapter,
    parentRegistry: ToolRegistry,
): Promise<string> {

    log(`[SubAgent] ▶ 启动子任务`);

    // ─── 构建子 Agent 工具集 ───
    // 子 Agent 拥有所有基础工具，但【没有 task 工具】（防止递归嵌套）
    // 也排除 compact 工具（子 Agent 生命周期短，不需要压缩）
    const excludeTools = new Set(['task', 'compact']);
    const childTools = parentRegistry.getToolDefinitions().filter(
        t => !excludeTools.has(t.function.name)
    );

    log(`[SubAgent] 工具集: ${childTools.map(t => t.function.name).join(', ')} (${childTools.length} 个)`);

    // ─── 独立上下文（核心隔离） ───
    const messages: ChatMessage[] = [
        { role: 'system', content: SUBAGENT_SYSTEM },
        { role: 'user', content: prompt },
    ];

    let fullText = '';

    try {
        // ─── 子 Agent Loop ───
        let round = 0;

        while (round < MAX_SUBAGENT_ROUNDS) {
            round++;
            let hasToolCalls = false;

            log(`[SubAgent]   round ${round}/${MAX_SUBAGENT_ROUNDS}`);

            for await (const chunk of llm.streamChat(messages, childTools)) {
                if (typeof chunk === 'string') {
                    fullText += chunk;
                } else {
                    // 工具调用
                    hasToolCalls = true;

                    messages.push({
                        role: 'assistant',
                        content: fullText || '',
                        tool_calls: chunk,
                    });

                    for (const tc of chunk) {
                        log(`[SubAgent]     🔧 tool_use: ${tc.function.name}`);
                        const result = await parentRegistry.executeTool(tc);
                        messages.push({
                            role: 'tool',
                            content: result,
                            tool_call_id: tc.id,
                            name: tc.function.name,
                        });
                    }

                    fullText = '';
                }
            }

            // 退出条件: 无工具调用
            if (!hasToolCalls) {
                log(`[SubAgent] ✅ 完成 (round=${round})`);
                break;
            }
        }

        if (round >= MAX_SUBAGENT_ROUNDS) {
            log(`[SubAgent] ⚠️ 达到安全上限 ${MAX_SUBAGENT_ROUNDS} 轮`);
        }

    } catch (err) {
        logError('[SubAgent] 执行错误', err);
        fullText = `子任务执行失败: ${err instanceof Error ? err.message : String(err)}`;
    }

    // ─── 子 Agent 消息全部丢弃，只返回摘要 ───
    const summary = fullText || '(子任务无输出)';
    log(`[SubAgent] ◼ 返回摘要`);
    return summary;
}

/**
 * 创建 task 工具 handler — 用于父 Agent 委派子任务 (S04)
 */
export function createTaskHandler(
    llm: LLMAdapter,
    parentRegistry: ToolRegistry,
): ToolHandler {
    return {
        name: 'task',
        definition: {
            type: 'function',
            function: {
                name: 'task',
                description: '委派子任务给独立的子智能体执行。子智能体拥有干净的上下文，完成后仅返回结果摘要。适用于需要大量探索但只需简短答案的任务（如"查找项目使用的测试框架"、"分析某个模块的结构"）。',
                parameters: {
                    type: 'object',
                    properties: {
                        prompt: {
                            type: 'string',
                            description: '子任务的详细描述。要具体清晰，子智能体会基于此独立工作。',
                        },
                    },
                    required: ['prompt'],
                },
            },
        },
        execute: async (args) => {
            const prompt = args.prompt as string;
            if (!prompt) {
                return JSON.stringify({ error: '缺少子任务描述 (prompt)' });
            }
            return runSubAgent(prompt, llm, parentRegistry);
        },
    };
}
