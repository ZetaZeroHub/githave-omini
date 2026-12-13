import * as cp from 'child_process';
import type { ToolHandler } from './tool-registry';
import { ContextBuilder } from './context-builder';
import { log, logError } from '../utils/logger';

/** 后台任务输出最大长度 */
const MAX_BG_OUTPUT = 50000;

/** 后台任务超时（毫秒） */
const BG_TIMEOUT_MS = 300_000; // 5 分钟

/** 通知摘要最大长度 */
const NOTIFICATION_SUMMARY_LEN = 500;

/**
 * 后台任务信息
 */
interface BackgroundTask {
    id: string;
    command: string;
    status: 'running' | 'completed' | 'failed';
    output?: string;
    startTime: number;
}

/**
 * 后台通知
 */
interface BackgroundNotification {
    taskId: string;
    command: string;
    status: 'completed' | 'failed';
    result: string;
}

/**
 * BackgroundManager — 后台任务管理器 (S08)
 *
 * 核心理念: "慢操作丢后台，agent 继续想下一步"
 *
 * 设计模式:
 *   - 主线程保持单线程 — Agent 循环不变
 *   - 只有子进程 I/O 被并行化 — spawn 后立即返回
 *   - 通知队列 — 线程安全的 append-only
 *   - drain — 每次 LLM 调用前排空
 */
export class BackgroundManager {
    private tasks: Map<string, BackgroundTask> = new Map();
    private notificationQueue: BackgroundNotification[] = [];
    private idCounter: number = 0;

    /**
     * 生成唯一任务 ID
     */
    private genId(): string {
        this.idCounter++;
        return `bg_${this.idCounter}_${Date.now().toString(36)}`;
    }

    /**
     * 启动后台命令，立即返回
     */
    run(command: string): string {
        const taskId = this.genId();
        const cwd = ContextBuilder.getWorkspaceRoot() || process.cwd();

        const task: BackgroundTask = {
            id: taskId,
            command,
            status: 'running',
            startTime: Date.now(),
        };
        this.tasks.set(taskId, task);

        log(`[BackgroundManager] ▶ 启动后台任务 ${taskId}`);

        // 异步执行命令
        const child = cp.exec(command, {
            cwd,
            timeout: BG_TIMEOUT_MS,
            maxBuffer: MAX_BG_OUTPUT * 2,
        }, (error, stdout, stderr) => {
            const output = ((stdout || '') + (stderr || '')).trim().substring(0, MAX_BG_OUTPUT);

            if (error) {
                task.status = 'failed';
                task.output = output || error.message;
                log(`[BackgroundManager] ❌ 任务 ${taskId} 失败`);
            } else {
                task.status = 'completed';
                task.output = output;
                log(`[BackgroundManager] ✅ 任务 ${taskId} 完成 (${output.length} chars)`);
            }

            // 加入通知队列
            this.notificationQueue.push({
                taskId,
                command,
                status: task.status as 'completed' | 'failed',
                result: (task.output || '').substring(0, NOTIFICATION_SUMMARY_LEN),
            });
        });

        // 确保子进程不阻塞主进程退出
        child.unref?.();

        return `后台任务 ${taskId} 已启动: ${command}`;
    }

    /**
     * 排空通知队列（每次 LLM 调用前调用）— drain 模式
     *
     * 取出并清空，防止重复通知
     */
    drainNotifications(): BackgroundNotification[] {
        const notifs = [...this.notificationQueue];
        this.notificationQueue = [];
        if (notifs.length > 0) {
            log(`[BackgroundManager] 📬 drain: 排出 ${notifs.length} 条通知`);
        }
        return notifs;
    }

    /**
     * 格式化通知为注入消息
     */
    formatNotifications(notifs: BackgroundNotification[]): string {
        const lines = notifs.map(n =>
            `[${n.taskId}] (${n.status}) ${n.command}\n  → ${n.result}`
        );
        return `<background-results>\n${lines.join('\n\n')}\n</background-results>`;
    }

    /**
     * 查看所有后台任务状态
     */
    getStatus(): string {
        if (this.tasks.size === 0) {
            return '(无后台任务)';
        }

        const icons: Record<string, string> = {
            running: '🔄',
            completed: '✅',
            failed: '❌',
        };

        const lines: string[] = [];
        for (const [id, task] of this.tasks) {
            const icon = icons[task.status] || '?';
            const elapsed = Math.round((Date.now() - task.startTime) / 1000);
            lines.push(`  ${icon} ${id}: ${task.command} (${elapsed}s)`);
        }
        return lines.join('\n');
    }

    /**
     * 获取完成任务的完整输出
     */
    getOutput(taskId: string): string {
        const task = this.tasks.get(taskId);
        if (!task) {
            return JSON.stringify({ error: `未知任务: ${taskId}` });
        }
        if (task.status === 'running') {
            return '(任务仍在运行中...)';
        }
        return task.output || '(无输出)';
    }

    /**
     * 是否有待排空的通知
     */
    hasPendingNotifications(): boolean {
        return this.notificationQueue.length > 0;
    }

    /**
     * 清理已完成的任务记录
     */
    cleanCompleted(): void {
        for (const [id, task] of this.tasks) {
            if (task.status !== 'running') {
                this.tasks.delete(id);
            }
        }
        log('[BackgroundManager] 已清理完成的任务');
    }
}

/**
 * 创建 3 个后台任务工具 handler (S08)
 */
export function createBackgroundHandlers(bgManager: BackgroundManager): ToolHandler[] {
    return [
        // ─── bg_run: 启动后台命令 ───
        {
            name: 'bg_run',
            definition: {
                type: 'function',
                function: {
                    name: 'bg_run',
                    description: '在后台启动一个耗时命令（如 npm install、pytest、docker build），立即返回任务 ID。命令完成后会在下一轮自动收到通知。',
                    parameters: {
                        type: 'object',
                        properties: {
                            command: { type: 'string', description: '要执行的 shell 命令' },
                        },
                        required: ['command'],
                    },
                },
            },
            execute: async (args) => {
                const command = args.command as string;
                if (!command) {
                    return JSON.stringify({ error: '缺少命令 (command)' });
                }
                return bgManager.run(command);
            },
        },

        // ─── bg_status: 查看所有后台任务 ───
        {
            name: 'bg_status',
            definition: {
                type: 'function',
                function: {
                    name: 'bg_status',
                    description: '查看所有后台任务的状态（运行中/已完成/失败）。',
                    parameters: { type: 'object', properties: {} },
                },
            },
            execute: async (_args) => {
                return bgManager.getStatus();
            },
        },

        // ─── bg_output: 获取完成任务的完整输出 ───
        {
            name: 'bg_output',
            definition: {
                type: 'function',
                function: {
                    name: 'bg_output',
                    description: '获取已完成后台任务的完整输出。通知中只包含摘要，需要详细结果时调用此工具。',
                    parameters: {
                        type: 'object',
                        properties: {
                            task_id: { type: 'string', description: '后台任务 ID' },
                        },
                        required: ['task_id'],
                    },
                },
            },
            execute: async (args) => {
                return bgManager.getOutput(args.task_id as string);
            },
        },
    ];
}
