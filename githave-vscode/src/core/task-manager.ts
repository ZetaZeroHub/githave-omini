import * as fs from 'fs';
import * as path from 'path';
import type { ToolHandler } from './tool-registry';
import { log, logError } from '../utils/logger';

/**
 * 任务状态
 */
export type TaskStatus = 'pending' | 'in_progress' | 'completed';

/**
 * 持久化任务结构
 */
export interface TaskItem {
    id: number;
    subject: string;
    description: string;
    status: TaskStatus;
    blockedBy: number[];
    blocks: number[];
    owner: string;
    worktree: string;
}

/**
 * TaskManager — 持久化任务图 (S07)
 *
 * 核心理念: "大目标拆成小任务，排好序，记在磁盘上"
 *
 * 与 S03 TodoManager 的区别:
 *   - TodoManager: 内存扁平清单，上下文压缩后丢失
 *   - TaskManager: 磁盘持久化 DAG，跨会话存活
 *
 * 任务图随时回答三个问题:
 *   1. 什么可以做？ → pending 且 blockedBy 为空
 *   2. 什么被卡住？ → blockedBy 不为空
 *   3. 什么做完了？ → completed，自动解锁后续任务
 */
export class TaskManager {
    private tasksDir: string;
    private nextId: number;

    constructor(tasksDir: string) {
        this.tasksDir = tasksDir;
        if (!fs.existsSync(tasksDir)) {
            fs.mkdirSync(tasksDir, { recursive: true });
        }
        this.nextId = this.getMaxId() + 1;
        log(`[TaskManager] 初始化, 目录=${tasksDir}, nextId=${this.nextId}`);
    }

    // ─── 内部方法 ───

    private getMaxId(): number {
        const files = this.getTaskFiles();
        if (files.length === 0) { return 0; }
        const ids = files.map(f => parseInt(path.basename(f, '.json').replace('task_', ''), 10));
        return Math.max(...ids);
    }

    private getTaskFiles(): string[] {
        try {
            return fs.readdirSync(this.tasksDir)
                .filter(f => f.startsWith('task_') && f.endsWith('.json'))
                .map(f => path.join(this.tasksDir, f));
        } catch {
            return [];
        }
    }

    private taskPath(id: number): string {
        if (!Number.isSafeInteger(id) || id < 1) { throw new Error('任务编号无效。'); }
        return path.join(this.tasksDir, `task_${id}.json`);
    }

    private loadTask(id: number): TaskItem {
        const content = fs.readFileSync(this.taskPath(id), 'utf-8');
        return JSON.parse(content) as TaskItem;
    }

    private saveTask(task: TaskItem): void {
        fs.writeFileSync(this.taskPath(task.id), JSON.stringify(task, null, 2));
    }

    // ─── CRUD ───

    /**
     * 创建新任务
     */
    create(subject: string, description: string = ''): string {
        const task: TaskItem = {
            id: this.nextId,
            subject,
            description,
            status: 'pending',
            blockedBy: [],
            blocks: [],
            owner: '',
            worktree: '',
        };
        this.saveTask(task);
        this.nextId++;
        log(`[TaskManager] 创建任务 #${task.id}`);
        return JSON.stringify(task, null, 2);
    }

    /**
     * 获取单个任务
     */
    get(taskId: number): string {
        try {
            const task = this.loadTask(taskId);
            return JSON.stringify(task, null, 2);
        } catch {
            return JSON.stringify({ error: `任务 #${taskId} 不存在` });
        }
    }

    /**
     * 列出所有任务
     */
    listAll(): string {
        const files = this.getTaskFiles();
        if (files.length === 0) {
            return '(暂无任务)';
        }

        const tasks: TaskItem[] = files.map(f => JSON.parse(fs.readFileSync(f, 'utf-8')));
        tasks.sort((a, b) => a.id - b.id);

        const icons: Record<TaskStatus, string> = {
            pending: '⏳',
            in_progress: '🔄',
            completed: '✅',
        };

        const lines = tasks.map(t => {
            const icon = icons[t.status] || '?';
            const blocked = t.blockedBy.length > 0 ? ` [blocked by #${t.blockedBy.join(', #')}]` : '';
            const owner = t.owner ? ` (@${t.owner})` : '';
            const wt = t.worktree ? ` 🌳${t.worktree}` : '';
            return `  ${icon} #${t.id}: ${t.subject}${blocked}${owner}${wt}`;
        });

        const total = tasks.length;
        const completed = tasks.filter(t => t.status === 'completed').length;
        const inProgress = tasks.filter(t => t.status === 'in_progress').length;
        const actionable = tasks.filter(t => t.status === 'pending' && t.blockedBy.length === 0).length;

        lines.push('');
        lines.push(`统计: ${completed}/${total} 完成, ${inProgress} 进行中, ${actionable} 可执行`);

        return lines.join('\n');
    }

    /**
     * 更新任务状态和依赖
     */
    update(taskId: number, options: {
        status?: TaskStatus;
        addBlockedBy?: number;
    }): string {
        try {
            const task = this.loadTask(taskId);

            // 更新状态
            if (options.status) {
                task.status = options.status;
                log(`[TaskManager] 任务 #${taskId} → ${options.status}`);

                // 完成时自动解锁后续任务
                if (options.status === 'completed') {
                    this.clearDependency(taskId);
                }
            }

            // 添加依赖
            if (options.addBlockedBy !== undefined && !task.blockedBy.includes(options.addBlockedBy)) {
                task.blockedBy.push(options.addBlockedBy);
                // 双向写入
                try {
                    const blocker = this.loadTask(options.addBlockedBy);
                    if (!blocker.blocks.includes(taskId)) {
                        blocker.blocks.push(taskId);
                        this.saveTask(blocker);
                    }
                } catch {
                    logError(`[TaskManager] 依赖任务 #${options.addBlockedBy} 不存在`);
                }
            }

            this.saveTask(task);
            return JSON.stringify(task, null, 2);
        } catch {
            return JSON.stringify({ error: `任务 #${taskId} 不存在` });
        }
    }

    /**
     * 完成任务时自动解锁依赖链
     */
    private clearDependency(completedId: number): void {
        const files = this.getTaskFiles();
        let unblocked = 0;
        for (const f of files) {
            const task: TaskItem = JSON.parse(fs.readFileSync(f, 'utf-8'));
            if (task.blockedBy.includes(completedId)) {
                task.blockedBy = task.blockedBy.filter(id => id !== completedId);
                this.saveTask(task);
                unblocked++;
            }
        }
        if (unblocked > 0) {
            log(`[TaskManager] 任务 #${completedId} 完成, 解锁了 ${unblocked} 个后续任务`);
        }
    }

    /**
     * 清空所有任务（慎用）
     */
    clearAll(): void {
        const files = this.getTaskFiles();
        for (const f of files) {
            fs.unlinkSync(f);
        }
        this.nextId = 1;
        log('[TaskManager] 所有任务已清空');
    }

    // ─── S12: Worktree 绑定 ───

    /**
     * 将 worktree 绑定到任务（S12）
     */
    bindWorktree(taskId: number, worktreeName: string): void {
        try {
            const task = this.loadTask(taskId);
            task.worktree = worktreeName;
            if (task.status === 'pending') {
                task.status = 'in_progress';
            }
            this.saveTask(task);
            log(`[TaskManager] 任务 #${taskId} 绑定 worktree: ${worktreeName}`);
        } catch {
            logError(`[TaskManager] 绑定 worktree 失败: 任务 #${taskId} 不存在`);
        }
    }

    /**
     * 解除 worktree 绑定（S12）
     */
    unbindWorktree(taskId: number): void {
        try {
            const task = this.loadTask(taskId);
            task.worktree = '';
            this.saveTask(task);
            log(`[TaskManager] 任务 #${taskId} 解除 worktree 绑定`);
        } catch {
            logError(`[TaskManager] 解绑 worktree 失败: 任务 #${taskId} 不存在`);
        }
    }
}

/**
 * 创建 4 个任务管理工具 handler (S07)
 */
export function createTaskManagerHandlers(taskManager: TaskManager): ToolHandler[] {
    return [
        // ─── task_create ───
        {
            name: 'task_create',
            definition: {
                type: 'function',
                function: {
                    name: 'task_create',
                    description: '创建一个新的持久化任务。任务会保存到磁盘，跨会话存活。',
                    parameters: {
                        type: 'object',
                        properties: {
                            subject: { type: 'string', description: '任务标题' },
                            description: { type: 'string', description: '任务详细描述（可选）' },
                        },
                        required: ['subject'],
                    },
                },
            },
            execute: async (args) => {
                return taskManager.create(
                    args.subject as string,
                    (args.description as string) || '',
                );
            },
        },

        // ─── task_update ───
        {
            name: 'task_update',
            definition: {
                type: 'function',
                function: {
                    name: 'task_update',
                    description: '更新任务状态或依赖。完成任务时会自动解锁后续任务。',
                    parameters: {
                        type: 'object',
                        properties: {
                            task_id: { type: 'number', description: '任务 ID' },
                            status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: '新状态' },
                            add_blocked_by: { type: 'number', description: '添加前置依赖任务 ID' },
                        },
                        required: ['task_id'],
                    },
                },
            },
            execute: async (args) => {
                return taskManager.update(args.task_id as number, {
                    status: args.status as TaskStatus | undefined,
                    addBlockedBy: args.add_blocked_by as number | undefined,
                });
            },
        },

        // ─── task_list ───
        {
            name: 'task_list',
            definition: {
                type: 'function',
                function: {
                    name: 'task_list',
                    description: '列出所有持久化任务，包含状态和依赖关系。',
                    parameters: { type: 'object', properties: {} },
                },
            },
            execute: async (_args) => {
                return taskManager.listAll();
            },
        },

        // ─── task_get ───
        {
            name: 'task_get',
            definition: {
                type: 'function',
                function: {
                    name: 'task_get',
                    description: '获取单个任务的详细信息。',
                    parameters: {
                        type: 'object',
                        properties: {
                            task_id: { type: 'number', description: '任务 ID' },
                        },
                        required: ['task_id'],
                    },
                },
            },
            execute: async (args) => {
                return taskManager.get(args.task_id as number);
            },
        },
    ];
}
