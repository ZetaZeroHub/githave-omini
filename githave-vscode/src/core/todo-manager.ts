import type { ToolHandler } from './tool-registry';
import { log } from '../utils/logger';

/** 任务状态 */
export type TodoStatus = 'pending' | 'in_progress' | 'completed';

/** 单个任务项 */
export interface TodoItem {
    id: string;
    text: string;
    status: TodoStatus;
}

/**
 * TodoManager — 任务计划管理器 (S03)
 *
 * 核心约束: 同一时间只允许一个 in_progress
 * 核心机制: nag reminder — 模型连续 N 轮不调用 todo 时注入提醒
 *
 * "没有计划的 agent 走哪算哪" — 先列步骤再动手，完成率翻倍。
 */
export class TodoManager {
    private items: TodoItem[] = [];
    private roundsSinceTodo: number = 0;

    /** nag reminder 触发轮数阈值 */
    static readonly NAG_THRESHOLD = 3;

    /**
     * 更新任务列表
     * @throws 如果超过一个 in_progress 任务
     */
    update(items: TodoItem[]): string {
        const validated: TodoItem[] = [];
        let inProgressCount = 0;

        for (const item of items) {
            const status = item.status || 'pending';
            if (status === 'in_progress') {
                inProgressCount++;
            }
            validated.push({
                id: item.id,
                text: item.text,
                status: status as TodoStatus,
            });
        }

        if (inProgressCount > 1) {
            return JSON.stringify({
                error: '同时只能有一个 in_progress 任务。请先完成当前任务再开始下一个。',
            });
        }

        this.items = validated;
        this.roundsSinceTodo = 0; // 重置计数器
        log(`[TodoManager] 更新任务: ${validated.length} 项, in_progress=${inProgressCount}`);
        return this.render();
    }

    /**
     * 渲染可读的任务清单
     */
    render(): string {
        if (this.items.length === 0) {
            return '(空计划)';
        }

        const icons: Record<TodoStatus, string> = {
            pending: '[ ]',
            in_progress: '[>]',
            completed: '[x]',
        };

        const lines = this.items.map(
            item => `  ${icons[item.status]} ${item.id}: ${item.text}`
        );

        const total = this.items.length;
        const completed = this.items.filter(i => i.status === 'completed').length;
        const progress = `\n进度: ${completed}/${total} (${Math.round(completed / total * 100)}%)`;

        return lines.join('\n') + progress;
    }

    /**
     * 获取当前任务列表（供外部读取）
     */
    getItems(): TodoItem[] {
        return [...this.items];
    }

    /**
     * 检查是否有活跃计划
     */
    hasActivePlan(): boolean {
        return this.items.length > 0;
    }

    /**
     * 记录一轮 Agent 循环（非 todo 调用）
     */
    tickRound(): void {
        this.roundsSinceTodo++;
    }

    /**
     * 记录 todo 工具被调用
     */
    onTodoCalled(): void {
        this.roundsSinceTodo = 0;
    }

    /**
     * 检查是否需要注入 nag reminder
     */
    shouldNag(): boolean {
        return this.hasActivePlan() && this.roundsSinceTodo >= TodoManager.NAG_THRESHOLD;
    }

    /**
     * 获取 nag reminder 文本
     */
    getNagReminder(): string {
        return '<reminder>你有一个活跃的任务计划，请调用 todo 工具更新进度。当前状态:\n'
            + this.render()
            + '\n</reminder>';
    }

    /**
     * 清空所有任务
     */
    clear(): void {
        this.items = [];
        this.roundsSinceTodo = 0;
        log('[TodoManager] 任务清单已清空');
    }
}

/**
 * 创建 todo 工具 handler
 */
export function createTodoHandler(todoManager: TodoManager): ToolHandler {
    return {
        name: 'todo',
        definition: {
            type: 'function',
            function: {
                name: 'todo',
                description: '管理任务计划。多步任务请先用此工具列出步骤再执行。同一时间只能有一个 in_progress 任务。\n状态: pending(待做) → in_progress(进行中) → completed(已完成)',
                parameters: {
                    type: 'object',
                    properties: {
                        items: {
                            type: 'array',
                            description: '完整的任务列表（每次调用传入全部任务的最新状态）',
                            items: {
                                type: 'object',
                                properties: {
                                    id: { type: 'string', description: '任务唯一标识' },
                                    text: { type: 'string', description: '任务描述' },
                                    status: {
                                        type: 'string',
                                        enum: ['pending', 'in_progress', 'completed'],
                                        description: '任务状态',
                                    },
                                },
                                required: ['id', 'text', 'status'],
                            },
                        },
                    },
                    required: ['items'],
                },
            },
        },
        execute: async (args) => {
            const items = args.items as TodoItem[];
            if (!Array.isArray(items)) {
                return JSON.stringify({ error: '参数 items 必须是数组' });
            }
            return todoManager.update(items);
        },
    };
}
