import { LLMAdapter, ChatMessage, ToolCall } from '../core/llm-adapter';
import { ToolRegistry } from '../core/tool-registry';
import { TodoManager } from '../core/todo-manager';
import { ContextCompactor } from '../core/context-compactor';
import { BackgroundManager } from '../core/background-manager';
import { ContextBuilder } from '../core/context-builder';
import { buildSystemPromptAct, buildSystemPromptPlan } from '../utils/constants';
import { getDefaultChatMode } from '../utils/config';
import { log, logError } from '../utils/logger';

export type ChatMode = 'act' | 'plan';

/**
 * Agent Loop 安全上限
 * 超过此轮次强制退出，防止无限循环
 */
const MAX_AGENT_ROUNDS = 15;

/**
 * ChatController — Agent Loop 核心 (S01-S08)
 *
 * 整合了以下机制:
 *   S01 — while 循环 + stop_reason 退出
 *   S02 — Dispatch Map 工具分发
 *   S03 — TodoManager + Nag Reminder
 *   S04 — SubAgent (通过 task 工具)
 *   S05 — SkillLoader (通过 load_skill 工具)
 *   S06 — ContextCompactor 三层压缩
 *   S07 — TaskManager (通过 task_* 工具)
 *   S08 — BackgroundManager drain 通知
 */
export class ChatController {
    private llm: LLMAdapter;
    private toolRegistry: ToolRegistry;
    private todoManager: TodoManager;
    private compactor: ContextCompactor;
    private bgManager: BackgroundManager;
    private messages: ChatMessage[] = [];
    private mode: ChatMode;
    private abortController: AbortController | null = null;
    private skillDescriptions: string;

    constructor(
        llm: LLMAdapter,
        toolRegistry: ToolRegistry,
        todoManager: TodoManager,
        compactor: ContextCompactor,
        bgManager: BackgroundManager,
        skillDescriptions: string = '(暂无可用技能)',
    ) {
        this.llm = llm;
        this.toolRegistry = toolRegistry;
        this.todoManager = todoManager;
        this.compactor = compactor;
        this.bgManager = bgManager;
        this.skillDescriptions = skillDescriptions;
        this.mode = getDefaultChatMode();
    }

    getMode(): ChatMode {
        return this.mode;
    }

    toggleMode(): ChatMode {
        this.mode = this.mode === 'act' ? 'plan' : 'act';
        return this.mode;
    }

    setMode(mode: ChatMode) {
        this.mode = mode;
    }

    clearHistory() {
        this.messages = [];
        this.todoManager.clear();
    }

    getHistory(): ChatMessage[] {
        return [...this.messages];
    }

    /** 获取 messages 引用（供 compact handler 使用） */
    getMessages(): ChatMessage[] {
        return this.messages;
    }

    /** 替换 messages（供 compact handler 使用） */
    setMessages(msgs: ChatMessage[]): void {
        this.messages = msgs;
    }

    getTodoManager(): TodoManager {
        return this.todoManager;
    }

    cancelStream() {
        if (this.abortController) {
            this.abortController.abort();
        }
    }

    /**
     * Agent Loop — 发送消息并循环执行工具直到完成 (S01)
     *
     * 集成 S03 Nag Reminder + S06 Context Compaction
     */
    async sendMessage(
        userMessage: string,
        onChunk: (text: string) => void,
        onToolCall?: (name: string, status: 'calling' | 'done') => void,
        onDone?: (fullText: string) => void,
        onError?: (error: string) => void,
        onTodoUpdate?: (rendered: string) => void,
    ) {
        if (this.abortController) { onError?.('请等待当前回复完成。'); return; }
        const controller = new AbortController();
        const mode = this.mode;

        // ─── 准备消息 ───
        const editorCtx = ContextBuilder.getCurrentContext();
        const contextMsg = ContextBuilder.formatContextMessage(editorCtx);
        const systemPrompt = this.mode === 'act'
            ? buildSystemPromptAct(this.skillDescriptions)
            : buildSystemPromptPlan(this.skillDescriptions);

        if (this.messages[0]?.role === 'system') { this.messages[0].content = systemPrompt; }
        else { this.messages.unshift({ role: 'system', content: systemPrompt }); }

        const fullUserMsg = `${userMessage}\n\n---\n[编辑器上下文]\n${contextMsg}`;
        this.messages.push({ role: 'user', content: fullUserMsg });

        const tools = this.toolRegistry.getToolDefinitions(mode);
        this.abortController = controller;
        let fullText = '';

        log(`[AgentLoop] ▶ 开始, mode=${this.mode}, tools=${tools.length}, historyLen=${this.messages.length}`);

        try {
            // ═══════════════════════════════════════════
            // ★ Agent Loop — while + stop_reason (S01)
            // ═══════════════════════════════════════════
            let round = 0;

            while (round < MAX_AGENT_ROUNDS) {
                round++;
                let hasToolCalls = false;
                let roundToolCount = 0;

                log(`[AgentLoop] ── round ${round}/${MAX_AGENT_ROUNDS} ──`);

                // ─── Layer 1: micro_compact (S06) ───
                this.compactor.microCompact(this.messages);

                // ─── Layer 2: auto_compact (S06) ───
                if (this.compactor.shouldAutoCompact(this.messages)) {
                    const compacted = await this.compactor.autoCompact(this.messages);
                    controller.signal.throwIfAborted();
                    this.messages = compacted;
                    log(`[AgentLoop] 🗜️ auto_compact 完成, 新 messagesLen=${this.messages.length}`);
                }

                // ─── Background Notifications drain (S08) ───
                const bgNotifs = this.bgManager.drainNotifications();
                if (bgNotifs.length > 0) {
                    const notifText = this.bgManager.formatNotifications(bgNotifs);
                    this.messages.push({ role: 'user', content: notifText });
                    this.messages.push({ role: 'assistant', content: '收到后台任务结果，继续处理。' });
                    log(`[AgentLoop] 📬 后台通知注入: ${bgNotifs.length} 条`);
                }

                // ─── Nag Reminder 注入 (S03) ───
                if (this.todoManager.shouldNag()) {
                    const reminder = this.todoManager.getNagReminder();
                    this.messages.push({ role: 'user', content: reminder });
                    this.messages.push({ role: 'assistant', content: 'Noted. Let me update my plan.' });
                    log(`[AgentLoop] 💡 Nag reminder 已注入`);
                }

                // ─── LLM 调用 ───
                for await (const chunk of this.llm.streamChat(
                    this.messages,
                    tools,
                    controller.signal
                )) {
                    controller.signal.throwIfAborted();
                    if (typeof chunk === 'string') {
                        fullText += chunk;
                        onChunk(chunk);
                    } else {
                        // ─── 工具调用 ───
                        hasToolCalls = true;
                        roundToolCount = chunk.length;

                        this.messages.push({
                            role: 'assistant',
                            content: fullText || '',
                            tool_calls: chunk,
                        });

                        for (const tc of chunk) {
                            const toolName = tc.function.name;
                            onToolCall?.(toolName, 'calling');
                            log(`[AgentLoop]   🔧 tool_use: ${toolName}`);

                            const result = await this.toolRegistry.executeTool(tc, mode, controller.signal);
                            controller.signal.throwIfAborted();

                            this.messages.push({
                                role: 'tool',
                                content: result,
                                tool_call_id: tc.id,
                                name: toolName,
                            });

                            onToolCall?.(toolName, 'done');

                            // ─── Todo 工具特殊处理 (S03) ───
                            if (toolName === 'todo') {
                                this.todoManager.onTodoCalled();
                                onTodoUpdate?.(this.todoManager.render());
                            }
                        }

                        fullText = '';
                    }
                }

                log(`[AgentLoop]   result: hasToolCalls=${hasToolCalls}, toolCount=${roundToolCount}, tokens≈${this.compactor.estimateTokens(this.messages)}`);

                // ═══════════════════════════════════════════
                // ★ 退出条件: stop_reason !== 'tool_calls' (S01)
                // ═══════════════════════════════════════════
                if (!hasToolCalls) {
                    log(`[AgentLoop] ✅ 退出: 无工具调用 (round=${round})`);
                    break;
                }

                this.todoManager.tickRound();
            }

            if (round >= MAX_AGENT_ROUNDS) {
                log(`[AgentLoop] ⚠️ 达到安全上限 ${MAX_AGENT_ROUNDS} 轮，强制退出`);
                fullText += `\n\n⚠️ 已达到最大执行轮次 (${MAX_AGENT_ROUNDS})，自动停止。`;
                onChunk(`\n\n⚠️ 已达到最大执行轮次 (${MAX_AGENT_ROUNDS})，自动停止。`);
            }

            controller.signal.throwIfAborted();
            if (fullText) {
                this.messages.push({ role: 'assistant', content: fullText });
            }

            log(`[AgentLoop] ◼ 完成, 总轮数=${round}, messagesLen=${this.messages.length}, tokens≈${this.compactor.estimateTokens(this.messages)}`);
            onDone?.(fullText);

        } catch (err) {
            if ((err as Error).name === 'AbortError') {
                log('[AgentLoop] ⏹ 用户中止');
                onDone?.('');
            } else {
                logError('[AgentLoop] 错误', err);
                onError?.(err instanceof Error ? err.message : String(err));
            }
        } finally {
            this.abortController = null;
        }
    }
}
