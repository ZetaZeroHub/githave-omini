import * as fs from 'fs';
import * as path from 'path';
import * as cp from 'child_process';
import { TaskManager, TaskStatus } from './task-manager';
import type { ToolHandler } from './tool-registry';
import { ContextBuilder } from './context-builder';
import { log, logError } from '../utils/logger';

/**
 * Worktree 注册信息
 */
interface WorktreeEntry {
    path: string;
    branch: string;
    taskId: number | null;
    status: 'active' | 'kept' | 'removed';
    createdAt: number;
}

/**
 * Worktree 注册表
 */
interface WorktreeIndex {
    worktrees: Record<string, WorktreeEntry>;
}

/**
 * EventLog — 事件流记录器（append-only JSONL）
 */
class EventLog {
    private filePath: string;

    constructor(filePath: string) {
        this.filePath = filePath;
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    emit(event: string, data?: Record<string, unknown>): void {
        const entry = {
            event,
            ts: Date.now(),
            ...data,
        };
        fs.appendFileSync(this.filePath, JSON.stringify(entry) + '\n');
        log(`[EventLog] ${event} ${data ? JSON.stringify(data) : ''}`);
    }

    readAll(): string {
        if (!fs.existsSync(this.filePath)) {
            return '(无事件记录)';
        }
        const text = fs.readFileSync(this.filePath, 'utf-8').trim();
        if (!text) { return '(无事件记录)'; }
        const lines = text.split('\n');
        // 返回最近 20 条
        return lines.slice(-20).join('\n');
    }
}

/**
 * WorktreeManager — Git Worktree 隔离管理器 (S12)
 *
 * 核心理念: "各干各的目录，互不干扰"
 *
 * 控制平面: .githave/tasks/ (任务图, S07)
 * 执行平面: .githave/worktrees/ (隔离目录)
 *
 * 双状态机:
 *   Task:     pending → in_progress → completed
 *   Worktree: absent → active → removed | kept
 *
 * 用 task_id 双向绑定两个状态机
 */
export class WorktreeManager {
    private baseDir: string;
    private indexPath: string;
    private index: WorktreeIndex;
    private events: EventLog;
    private taskManager: TaskManager;

    constructor(baseDir: string, taskManager: TaskManager) {
        this.baseDir = baseDir;
        this.indexPath = path.join(baseDir, 'index.json');
        this.events = new EventLog(path.join(baseDir, 'events.jsonl'));
        this.taskManager = taskManager;

        if (!fs.existsSync(baseDir)) {
            fs.mkdirSync(baseDir, { recursive: true });
        }
        this.index = this.loadIndex();
        log(`[WorktreeManager] 初始化, baseDir=${baseDir}, worktrees=${Object.keys(this.index.worktrees).length}`);
    }

    // ─── 索引持久化 ───

    private loadIndex(): WorktreeIndex {
        if (fs.existsSync(this.indexPath)) {
            try {
                return JSON.parse(fs.readFileSync(this.indexPath, 'utf-8'));
            } catch {
                return { worktrees: {} };
            }
        }
        return { worktrees: {} };
    }

    private saveIndex(): void {
        fs.writeFileSync(this.indexPath, JSON.stringify(this.index, null, 2));
    }

    // ─── Git 操作 ───

    private getRepoRoot(): string {
        return ContextBuilder.getWorkspaceRoot() || process.cwd();
    }

    private worktreePath(name: string): string {
        if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(name) || name in Object.prototype) {
            throw new Error('工作树名称只能使用字母、数字、短横线或下划线。');
        }
        return path.join(this.baseDir, name);
    }

    private runGit(args: string[]): string {
        const result = cp.execFileSync('git', args, {
            cwd: this.getRepoRoot(),
            encoding: 'utf-8',
            timeout: 30000,
        });
        return result.trim();
    }

    // ─── 核心操作 ───

    /**
     * 创建 worktree 并可选绑定任务
     */
    create(name: string, taskId?: number): string {
        if (this.index.worktrees[name]?.status === 'active') {
            return JSON.stringify({ error: `Worktree '${name}' 已存在` });
        }

        const wtPath = this.worktreePath(name);
        const branch = `wt/${name}`;

        this.events.emit('worktree.create.before', { name, taskId: taskId ?? null });

        try {
            this.runGit(['worktree', 'add', '-b', branch, wtPath, 'HEAD']);

            this.index.worktrees[name] = {
                path: wtPath,
                branch,
                taskId: taskId ?? null,
                status: 'active',
                createdAt: Date.now(),
            };
            this.saveIndex();

            // 绑定任务
            if (taskId !== undefined) {
                this.taskManager.bindWorktree(taskId, name);
            }

            this.events.emit('worktree.create.after', { name, taskId: taskId ?? null, path: wtPath });
            log(`[WorktreeManager] ✅ 创建 worktree: ${name} → ${wtPath}`);
            return `已创建 worktree '${name}' (分支: ${branch}, 路径: ${wtPath})`;

        } catch (err) {
            this.events.emit('worktree.create.failed', { name, error: String(err) });
            logError(`[WorktreeManager] 创建失败: ${name}`, err);
            return JSON.stringify({ error: `创建 worktree 失败: ${err instanceof Error ? err.message : String(err)}` });
        }
    }

    /**
     * 在指定 worktree 目录中执行命令
     */
    execIn(name: string, command: string): string {
        const wt = this.index.worktrees[name];
        if (wt && wt.path !== this.worktreePath(name)) { throw new Error('无效的工作树目录。'); }
        if (!wt || wt.status !== 'active') {
            return JSON.stringify({ error: `Worktree '${name}' 不存在或已移除` });
        }

        try {
            const result = cp.execSync(command, {
                cwd: wt.path,
                encoding: 'utf-8',
                timeout: 300000,
            });
            log('[WorktreeManager] 命令执行完成');
            return result.trim().substring(0, 50000);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return msg.substring(0, 50000);
        }
    }

    /**
     * 标记 worktree 为保留状态（不自动删除）
     */
    keep(name: string): string {
        const wt = this.index.worktrees[name];
        if (wt && wt.path !== this.worktreePath(name)) { throw new Error('无效的工作树目录。'); }
        if (!wt) { return JSON.stringify({ error: `Worktree '${name}' 不存在` }); }
        wt.status = 'kept';
        this.saveIndex();
        this.events.emit('worktree.keep', { name });
        log(`[WorktreeManager] 📌 保留 worktree: ${name}`);
        return `Worktree '${name}' 已标记为保留`;
    }

    /**
     * 删除 worktree，可选完成绑定任务
     */
    remove(name: string, force: boolean = false, completeTask: boolean = false): string {
        const wt = this.index.worktrees[name];
        if (wt && wt.path !== this.worktreePath(name)) { throw new Error('无效的工作树目录。'); }
        if (!wt) { return JSON.stringify({ error: `Worktree '${name}' 不存在` }); }

        this.events.emit('worktree.remove.before', { name });

        try {
            const args = ['worktree', 'remove', wt.path];
            if (force) { args.push('--force'); }
            this.runGit(args);

            // 完成绑定任务
            if (completeTask && wt.taskId !== null) {
                this.taskManager.update(wt.taskId, { status: 'completed' as TaskStatus });
                this.taskManager.unbindWorktree(wt.taskId);
                this.events.emit('task.completed', { taskId: wt.taskId, worktree: name });
            }

            wt.status = 'removed';
            this.saveIndex();

            this.events.emit('worktree.remove.after', { name, taskCompleted: completeTask });
            log(`[WorktreeManager] 🗑️ 移除 worktree: ${name}`);
            return `已移除 worktree '${name}'${completeTask ? ' (绑定任务已完成)' : ''}`;

        } catch (err) {
            this.events.emit('worktree.remove.failed', { name, error: String(err) });
            return JSON.stringify({ error: `移除失败: ${err instanceof Error ? err.message : String(err)}` });
        }
    }

    /**
     * 列出所有 worktree
     */
    listAll(): string {
        const entries = Object.entries(this.index.worktrees);
        if (entries.length === 0) {
            return '(无 worktree)';
        }

        const icons: Record<string, string> = {
            active: '🟢',
            kept: '📌',
            removed: '🔴',
        };

        const lines = entries.map(([name, wt]) => {
            const icon = icons[wt.status] || '?';
            const taskInfo = wt.taskId !== null ? ` [task #${wt.taskId}]` : '';
            return `  ${icon} ${name} (${wt.status})${taskInfo} — ${wt.branch}`;
        });

        return lines.join('\n');
    }

    /**
     * 获取事件流（最近 20 条）
     */
    getEvents(): string {
        return this.events.readAll();
    }
}

/**
 * 创建 6 个 Worktree 工具 handler (S12)
 */
export function createWorktreeHandlers(wtManager: WorktreeManager): ToolHandler[] {
    return [
        {
            name: 'worktree_create',
            definition: {
                type: 'function',
                function: {
                    name: 'worktree_create',
                    description: '创建一个隔离的 git worktree 目录，可选绑定持久化任务。每个任务在独立目录中工作，互不干扰。',
                    parameters: {
                        type: 'object',
                        properties: {
                            name: { type: 'string', description: 'Worktree 名称' },
                            task_id: { type: 'number', description: '要绑定的任务 ID（可选）' },
                        },
                        required: ['name'],
                    },
                },
            },
            execute: async (args) => {
                return wtManager.create(args.name as string, args.task_id as number | undefined);
            },
        },
        {
            name: 'worktree_exec',
            definition: {
                type: 'function',
                function: {
                    name: 'worktree_exec',
                    description: '在指定的 worktree 隔离目录中执行命令。命令的 cwd 指向该 worktree 的独立目录。',
                    parameters: {
                        type: 'object',
                        properties: {
                            name: { type: 'string', description: 'Worktree 名称' },
                            command: { type: 'string', description: '要执行的 shell 命令' },
                        },
                        required: ['name', 'command'],
                    },
                },
            },
            execute: async (args) => {
                return wtManager.execIn(args.name as string, args.command as string);
            },
        },
        {
            name: 'worktree_keep',
            definition: {
                type: 'function',
                function: {
                    name: 'worktree_keep',
                    description: '标记 worktree 为保留状态，不会被自动清理。',
                    parameters: {
                        type: 'object',
                        properties: {
                            name: { type: 'string', description: 'Worktree 名称' },
                        },
                        required: ['name'],
                    },
                },
            },
            execute: async (args) => {
                return wtManager.keep(args.name as string);
            },
        },
        {
            name: 'worktree_remove',
            definition: {
                type: 'function',
                function: {
                    name: 'worktree_remove',
                    description: '删除 worktree 隔离目录。可选同时完成绑定的任务。',
                    parameters: {
                        type: 'object',
                        properties: {
                            name: { type: 'string', description: 'Worktree 名称' },
                            force: { type: 'boolean', description: '是否强制删除（默认 false）' },
                            complete_task: { type: 'boolean', description: '是否同时完成绑定的任务（默认 false）' },
                        },
                        required: ['name'],
                    },
                },
            },
            execute: async (args) => {
                return wtManager.remove(
                    args.name as string,
                    (args.force as boolean) || false,
                    (args.complete_task as boolean) || false,
                );
            },
        },
        {
            name: 'worktree_list',
            definition: {
                type: 'function',
                function: {
                    name: 'worktree_list',
                    description: '列出所有 worktree 及其状态和绑定的任务。',
                    parameters: { type: 'object', properties: {} },
                },
            },
            execute: async (_args) => {
                return wtManager.listAll();
            },
        },
        {
            name: 'worktree_events',
            definition: {
                type: 'function',
                function: {
                    name: 'worktree_events',
                    description: '查看 worktree 事件流（最近 20 条操作记录）。',
                    parameters: { type: 'object', properties: {} },
                },
            },
            execute: async (_args) => {
                return wtManager.getEvents();
            },
        },
    ];
}
