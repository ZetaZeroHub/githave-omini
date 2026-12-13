import * as vscode from 'vscode';
import { log, logError } from '../utils/logger';
import type { ToolDefinition, ToolCall } from './llm-adapter';

/** 工具输出最大长度（防止上下文爆炸） */
const MAX_TOOL_OUTPUT = 50000;
const PLAN_TOOLS = new Set(['code_search','list_functions','index_check','module_graphs','function_ranking',
    'load_skill','task_list','task_get','list_teammates','todo']);
const REQUIRE_APPROVAL = new Set(['bg_run','worktree_create','worktree_exec','worktree_remove','spawn_teammate','task']);

/**
 * ToolHandler — 工具注册单元
 * 定义 + 执行绑定在一起，加工具只加一个 handler
 */
export interface ToolHandler {
    /** 工具唯一名称 */
    name: string;
    /** LLM function-calling schema */
    definition: ToolDefinition;
    /** 执行函数 */
    execute: (args: Record<string, unknown>) => Promise<string>;
}

/**
 * ToolRegistry — Dispatch Map 模式的工具注册表
 *
 * 核心思想 (S02):
 *   加工具 = 加 handler + 加 schema。循环永远不变。
 *   dispatch map 是一个 Map: {tool_name → handler}。
 *   一次 lookup 替代所有 if/elif 链。
 */
export class ToolRegistry {

    /** Dispatch Map: tool_name → ToolHandler */
    private handlers: Map<string, ToolHandler> = new Map();

    /**
     * 注册单个工具
     */
    registerTool(handler: ToolHandler): void {
        if (this.handlers.has(handler.name)) {
            log(`[ToolRegistry] ⚠️ 覆盖已有工具: ${handler.name}`);
        }
        this.handlers.set(handler.name, handler);
        log(`[ToolRegistry] ✅ 注册工具: ${handler.name}`);
    }

    /**
     * 批量注册工具
     */
    registerTools(handlers: ToolHandler[]): void {
        for (const handler of handlers) {
            this.registerTool(handler);
        }
        log(`[ToolRegistry] 共注册 ${this.handlers.size} 个工具`);
    }

    /**
     * 获取所有已注册工具的定义（注入给 LLM）
     */
    getToolDefinitions(mode: 'plan' | 'act' = 'act'): ToolDefinition[] {
        return Array.from(this.handlers.values())
            .filter(h => mode === 'act' || PLAN_TOOLS.has(h.name))
            .map(h => h.definition);
    }

    /**
     * 获取所有已注册工具名称
     */
    getToolNames(): string[] {
        return Array.from(this.handlers.keys());
    }

    /**
     * 检查工具是否已注册
     */
    hasTool(name: string): boolean {
        return this.handlers.has(name);
    }

    /**
     * 执行工具调用 — Dispatch Map 核心
     *
     * 一次 map.get() 替代 switch/case 链
     */
    async executeTool(toolCall: ToolCall, mode: 'plan' | 'act' = 'act', signal?: AbortSignal): Promise<string> {
        const name = toolCall.function.name;

        if (!vscode.workspace.isTrusted || (mode === 'plan' && !PLAN_TOOLS.has(name))) {
            return JSON.stringify({ error: '当前模式禁止执行该工具。' });
        }
        // 1. 解析参数
        let args: Record<string, unknown> = {};
        try {
            args = JSON.parse(toolCall.function.arguments || '{}');
        } catch {
            logError('[ToolRegistry] 工具参数格式无效');
            return JSON.stringify({ error: `工具参数解析失败: ${name}` });
        }

        if (!args || Array.isArray(args) || typeof args !== 'object') {
            return JSON.stringify({ error: '工具参数应为对象。' });
        }
        // 2. Dispatch Map 查找
        const handler = this.handlers.get(name);
        if (!handler) {
            logError(`[ToolRegistry] 未知工具: ${name}`);
            return JSON.stringify({ error: `未知工具: ${name}` });
        }

        // 3. 执行
        if (REQUIRE_APPROVAL.has(name)) {
            const detail = JSON.stringify(args, null, 2);
            if (detail.length > 8000 || !vscode.workspace.workspaceFolders?.length) {
                return JSON.stringify({ error: '操作参数过长或未打开工作区。' });
            }
            const allow = await vscode.window.showWarningMessage(
                'GitHave 请求执行 ' + name + '。该操作可能修改文件、执行命令或调用模型。',
                { modal: true, detail }, '仅允许本次'
            );
            if (allow !== '仅允许本次') { return JSON.stringify({ error: '用户未授权执行。' }); }
        }
        signal?.throwIfAborted();
        log(`[ToolRegistry] 执行工具: ${name}`);
        try {
            const result = await handler.execute(args);
            // 输出截断保护
            if (result.length > MAX_TOOL_OUTPUT) {
                log(`[ToolRegistry] ⚠️ 工具输出截断: ${name} (${result.length} → ${MAX_TOOL_OUTPUT})`);
                return result.substring(0, MAX_TOOL_OUTPUT) + '\n...[truncated]';
            }
            return result;
        } catch (err) {
            logError(`[ToolRegistry] 工具执行失败: ${name}`, err);
            return JSON.stringify({
                error: `工具执行失败: ${err instanceof Error ? err.message : String(err)}`,
            });
        }
    }
}
