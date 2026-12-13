import * as fs from 'fs';
import * as path from 'path';
import { LLMAdapter, ChatMessage } from './llm-adapter';
import { ToolRegistry } from './tool-registry';
import type { ToolHandler } from './tool-registry';
import { MessageBus } from './message-bus';
import { TaskManager, TaskStatus } from './task-manager';
import { log, logError } from '../utils/logger';

/** 队友 Agent Loop 安全上限 */
const TEAMMATE_MAX_ROUNDS = 30;

/**
 * 队友状态
 */
export type TeammateStatus = 'working' | 'idle' | 'shutdown';

/**
 * 队友信息
 */
export interface TeammateMeta {
    name: string;
    role: string;
    status: TeammateStatus;
    spawnTime: number;
}

/**
 * 协议请求（S10 FSM）
 */
interface ProtocolRequest {
    id: string;
    type: 'shutdown' | 'plan';
    target: string;
    from: string;
    status: 'pending' | 'approved' | 'rejected';
    payload?: string;
}

/**
 * TeammateManager — Agent 团队管理器 (S09+S10)
 *
 * S09: 持久化队友 + 守护线程 + 生命周期
 * S10: 请求-响应协议 FSM (shutdown/plan)
 *
 * 核心理念:
 *   - 每个队友有独立的 Agent Loop（守护线程）
 *   - 通过 MessageBus 收件箱异步通信
 *   - 通过 config.json 维护团队名册
 */
export class TeammateManager {
    private teamDir: string;
    private configPath: string;
    private members: TeammateMeta[] = [];
    private bus: MessageBus;
    private llm: LLMAdapter;
    private parentRegistry: ToolRegistry;
    private taskManager: TaskManager | null;
    private requests: Map<string, ProtocolRequest> = new Map();
    private idCounter: number = 0;

    constructor(
        teamDir: string,
        bus: MessageBus,
        llm: LLMAdapter,
        parentRegistry: ToolRegistry,
        taskManager: TaskManager | null = null,
    ) {
        this.teamDir = teamDir;
        this.configPath = path.join(teamDir, 'config.json');
        this.bus = bus;
        this.llm = llm;
        this.parentRegistry = parentRegistry;
        this.taskManager = taskManager;

        if (!fs.existsSync(teamDir)) {
            fs.mkdirSync(teamDir, { recursive: true });
        }
        this.loadConfig();
        log(`[TeammateManager] 初始化, 成员=${this.members.length}`);
    }

    // ─── 配置持久化 ───

    private loadConfig(): void {
        if (fs.existsSync(this.configPath)) {
            try {
                const data = JSON.parse(fs.readFileSync(this.configPath, 'utf-8'));
                this.members = data.members || [];
            } catch {
                this.members = [];
            }
        }
    }

    private saveConfig(): void {
        fs.writeFileSync(this.configPath, JSON.stringify({ members: this.members }, null, 2));
    }

    private genReqId(): string {
        this.idCounter++;
        return `req_${this.idCounter}_${Date.now().toString(36)}`;
    }

    // ─── S09: 队友生命周期 ───

    /**
     * 创建队友并在异步中启动 Agent Loop
     */
    spawn(name: string, role: string, prompt: string): string {
        if (typeof name !== 'string' || !/^[\p{L}\p{N}_-]{1,64}$/u.test(name)) {
            throw new Error('成员名称无效。');
        }
        // 检查重名
        if (this.members.some(m => m.name === name)) {
            return JSON.stringify({ error: `队友 '${name}' 已存在` });
        }

        const meta: TeammateMeta = {
            name,
            role,
            status: 'working',
            spawnTime: Date.now(),
        };
        this.members.push(meta);
        this.saveConfig();

        log(`[TeammateManager] 🚀 创建队友: ${name} (${role})`);

        // 启动异步 Agent Loop（使用 setTimeout 实现非阻塞）
        this.runTeammateLoop(name, role, prompt).catch(err => {
            logError(`[Teammate:${name}] 异常退出`, err);
            this.updateStatus(name, 'shutdown');
        });

        return `队友 '${name}' (${role}) 已启动，正在执行初始任务。`;
    }

    /**
     * 队友独立 Agent Loop
     */
    private async runTeammateLoop(name: string, role: string, prompt: string): Promise<void> {
        log(`[Teammate:${name}] ▶ 开始 Agent Loop`);

        // 构建队友工具集（排除 spawn_teammate 防嵌套、排除 compact）
        const excludeTools = new Set(['spawn_teammate', 'compact']);
        const childTools = this.parentRegistry.getToolDefinitions().filter(
            t => !excludeTools.has(t.function.name)
        );

        const systemPrompt = `你是团队成员 '${name}'，角色: ${role}。
你在一个 AI 团队中工作，通过邮箱 (send_message/read_inbox) 与其他成员沟通。
专注完成你的任务，完成后报告给 lead。`;

        const messages: ChatMessage[] = [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: prompt },
        ];

        let round = 0;
        let fullText = '';

        while (round < TEAMMATE_MAX_ROUNDS) {
            round++;

            // ── 每轮检查收件箱 ──
            const inbox = this.bus.readInbox(name);
            if (inbox.length > 0) {
                const inboxText = JSON.stringify(inbox, null, 2);
                messages.push({ role: 'user', content: `<inbox>${inboxText}</inbox>` });
                messages.push({ role: 'assistant', content: `收到 ${inbox.length} 条消息，继续处理。` });

                // S10: 处理协议消息
                for (const msg of inbox) {
                    if (msg.type === 'shutdown_request' && msg.request_id) {
                        // 自动批准关机（完成当前工作后退出）
                        log(`[Teammate:${name}] 收到关机请求 ${msg.request_id}, 批准`);
                        this.respondShutdown(name, msg.request_id, true, '当前工作已完成。');
                        this.updateStatus(name, 'shutdown');
                        return;
                    }
                }
            }

            let hasToolCalls = false;
            fullText = '';

            log(`[Teammate:${name}]   round ${round}/${TEAMMATE_MAX_ROUNDS}`);

            try {
                for await (const chunk of this.llm.streamChat(messages, childTools)) {
                    if (typeof chunk === 'string') {
                        fullText += chunk;
                    } else {
                        hasToolCalls = true;

                        messages.push({
                            role: 'assistant',
                            content: fullText || '',
                            tool_calls: chunk,
                        });

                        for (const tc of chunk) {
                            log(`[Teammate:${name}]     🔧 ${tc.function.name}`);
                            const result = await this.parentRegistry.executeTool(tc);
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
            } catch (err) {
                logError(`[Teammate:${name}] LLM 调用错误`, err);
                break;
            }

            if (!hasToolCalls) {
                log(`[Teammate:${name}] ✅ 完成 (round=${round})`);
                break;
            }
        }

        // 结束后进入 idle
        this.updateStatus(name, 'idle');
        log(`[Teammate:${name}] → IDLE`);

        // S11: 空闲轮询（自主认领任务）
        await this.idlePoll(name, role, messages);
    }

    /**
     * S11: 空闲阶段轮询 — 检查收件箱和任务看板
     */
    private async idlePoll(name: string, role: string, messages: ChatMessage[]): Promise<void> {
        const POLL_INTERVAL_MS = 5000;   // 5 秒
        const IDLE_TIMEOUT_MS = 60000;   // 60 秒
        const maxPolls = IDLE_TIMEOUT_MS / POLL_INTERVAL_MS;

        log(`[Teammate:${name}] 🔍 开始空闲轮询 (最多 ${maxPolls} 次)`);

        for (let i = 0; i < maxPolls; i++) {
            await this.sleep(POLL_INTERVAL_MS);

            // 1. 检查收件箱
            const inbox = this.bus.readInbox(name);
            if (inbox.length > 0) {
                log(`[Teammate:${name}] 📬 空闲中收到消息, 回到 WORK`);
                const inboxText = JSON.stringify(inbox, null, 2);

                // 检查是否有关机请求
                for (const msg of inbox) {
                    if (msg.type === 'shutdown_request' && msg.request_id) {
                        this.respondShutdown(name, msg.request_id, true, '空闲中，立即关机。');
                        this.updateStatus(name, 'shutdown');
                        return;
                    }
                }

                // 有新消息，重新进入 WORK
                this.updateStatus(name, 'working');
                messages.push({ role: 'user', content: `<inbox>${inboxText}</inbox>` });
                // 递归：重新进入 agent loop（通过调用 runTeammateLoop 的后半段）
                // 简化处理：直接返回，不递归
                return;
            }

            // 2. S11: 扫描未认领任务
            if (this.taskManager) {
                const unclaimed = this.scanUnclaimedTasks();
                if (unclaimed) {
                    log(`[Teammate] 自动认领任务 #${unclaimed.id}`);
                    this.claimTask(unclaimed.id, name);
                    this.updateStatus(name, 'working');

                    // 身份重注入 (S11)
                    if (messages.length <= 4) {
                        messages.unshift(
                            { role: 'user', content: `<identity>你是 '${name}', 角色: ${role}。继续工作。</identity>` },
                            { role: 'assistant', content: `我是 ${name}，继续。` },
                        );
                    }

                    // 返回让外层处理
                    return;
                }
            }
        }

        // 超时退出
        log(`[Teammate:${name}] ⏰ 空闲超时 ${IDLE_TIMEOUT_MS / 1000}s, 自动关闭`);
        this.updateStatus(name, 'shutdown');
    }

    // ─── S10: 协议 FSM ───

    /**
     * 领导发起关机请求
     */
    requestShutdown(teammate: string): string {
        const reqId = this.genReqId();
        this.requests.set(reqId, {
            id: reqId,
            type: 'shutdown',
            target: teammate,
            from: 'lead',
            status: 'pending',
        });
        this.bus.send('lead', teammate, '请优雅关机，完成当前工作后退出。', 'shutdown_request', { request_id: reqId });
        log(`[Protocol] 🛑 关机请求 ${reqId} → ${teammate}`);
        return `关机请求已发送: ${reqId} → ${teammate} (status: pending)`;
    }

    /**
     * 队友响应关机请求
     */
    private respondShutdown(sender: string, requestId: string, approve: boolean, reason: string): void {
        const req = this.requests.get(requestId);
        if (req) {
            req.status = approve ? 'approved' : 'rejected';
        }
        this.bus.send(sender, 'lead', reason, 'shutdown_response', { request_id: requestId, approve });
        log(`[Protocol] ${approve ? '✅' : '❌'} 关机响应 ${requestId}: ${approve ? 'approved' : 'rejected'}`);
    }

    /**
     * 队友提交计划审批
     */
    submitPlan(sender: string, plan: string): string {
        const reqId = this.genReqId();
        this.requests.set(reqId, {
            id: reqId,
            type: 'plan',
            target: 'lead',
            from: sender,
            status: 'pending',
            payload: plan,
        });
        this.bus.send(sender, 'lead', `审批计划:\n${plan}`, 'plan_request', { request_id: reqId });
        log(`[Protocol] 📋 计划审批 ${reqId}: ${sender}`);
        return `计划已提交审批: ${reqId} (status: pending)`;
    }

    /**
     * 领导审批计划
     */
    reviewPlan(requestId: string, approve: boolean, feedback: string = ''): string {
        const req = this.requests.get(requestId);
        if (!req) { return JSON.stringify({ error: `未知请求: ${requestId}` }); }

        req.status = approve ? 'approved' : 'rejected';
        const msg = feedback || (approve ? '计划已批准，开始执行。' : '计划被拒绝，请修改。');
        this.bus.send('lead', req.from, msg, 'plan_response', { request_id: requestId, approve });
        log(`[Protocol] ${approve ? '✅' : '❌'} 计划审批 ${requestId}: ${approve ? 'approved' : 'rejected'}`);
        return `计划 ${approve ? '已批准' : '已拒绝'}: ${requestId}`;
    }

    // ─── S11: 任务扫描与认领 ───

    /**
     * 扫描未认领任务
     */
    private scanUnclaimedTasks(): { id: number; subject: string } | null {
        if (!this.taskManager) { return null; }
        // 读取 task_list 输出来找未认领任务
        // 直接访问文件系统查找
        try {
            const listOutput = this.taskManager.listAll();
            // 简单检测：有 ⏳ 标记且没有 blocked 的
            const lines = listOutput.split('\n').filter(l => l.includes('⏳') && !l.includes('[blocked'));
            if (lines.length === 0) { return null; }

            // 提取第一个待执行任务的 ID
            const match = lines[0].match(/#(\d+):\s*(.+)/);
            if (!match) { return null; }

            return { id: parseInt(match[1], 10), subject: match[2].trim() };
        } catch {
            return null;
        }
    }

    /**
     * 认领任务
     */
    private claimTask(taskId: number, owner: string): void {
        if (!this.taskManager) { return; }
        this.taskManager.update(taskId, { status: 'in_progress' as TaskStatus });
        log(`[Teammate:${owner}] 🎯 认领任务 #${taskId}`);
    }

    // ─── 辅助 ───

    private updateStatus(name: string, status: TeammateStatus): void {
        const member = this.members.find(m => m.name === name);
        if (member) {
            member.status = status;
            this.saveConfig();
        }
    }

    private sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * 列出团队名册
     */
    listTeam(): string {
        if (this.members.length === 0) {
            return '(暂无团队成员)';
        }

        const icons: Record<TeammateStatus, string> = {
            working: '🔄',
            idle: '😴',
            shutdown: '⛔',
        };

        const lines = this.members.map(m => {
            const icon = icons[m.status] || '?';
            const elapsed = Math.round((Date.now() - m.spawnTime) / 1000);
            return `  ${icon} ${m.name} (${m.role}) - ${m.status} (${elapsed}s)`;
        });

        return lines.join('\n');
    }

    /**
     * 获取所有活跃成员名称
     */
    getActiveMembers(): string[] {
        return this.members
            .filter(m => m.status !== 'shutdown')
            .map(m => m.name);
    }

    /**
     * 清理所有已关闭的队友
     */
    dispose(): void {
        if (!this.members.length) { return; }
        // 标记所有为 shutdown
        for (const m of this.members) {
            m.status = 'shutdown';
        }
        this.saveConfig();
        log('[TeammateManager] 所有队友已关闭');
    }
}

/**
 * 创建团队管理工具 handlers (S09+S10+S11)
 */
export function createTeammateHandlers(teamManager: TeammateManager): ToolHandler[] {
    return [
        // ─── S09: spawn_teammate ───
        {
            name: 'spawn_teammate',
            definition: {
                type: 'function',
                function: {
                    name: 'spawn_teammate',
                    description: '创建一个团队成员并在后台启动其 Agent Loop。队友有独立的上下文和推理能力，通过邮箱通信。',
                    parameters: {
                        type: 'object',
                        properties: {
                            name: { type: 'string', description: '队友名称（唯一标识）' },
                            role: { type: 'string', description: '队友角色（如 tester、reviewer）' },
                            prompt: { type: 'string', description: '初始任务描述' },
                        },
                        required: ['name', 'role', 'prompt'],
                    },
                },
            },
            execute: async (args) => {
                return teamManager.spawn(
                    args.name as string,
                    args.role as string,
                    args.prompt as string,
                );
            },
        },

        // ─── S09: list_teammates ───
        {
            name: 'list_teammates',
            definition: {
                type: 'function',
                function: {
                    name: 'list_teammates',
                    description: '列出所有团队成员及其状态。',
                    parameters: { type: 'object', properties: {} },
                },
            },
            execute: async (_args) => {
                return teamManager.listTeam();
            },
        },

        // ─── S10: shutdown_teammate ───
        {
            name: 'shutdown_teammate',
            definition: {
                type: 'function',
                function: {
                    name: 'shutdown_teammate',
                    description: '向队友发送优雅关机请求。队友完成当前工作后会自动关闭。',
                    parameters: {
                        type: 'object',
                        properties: {
                            teammate: { type: 'string', description: '要关机的队友名称' },
                        },
                        required: ['teammate'],
                    },
                },
            },
            execute: async (args) => {
                return teamManager.requestShutdown(args.teammate as string);
            },
        },

        // ─── S10: submit_plan ───
        {
            name: 'submit_plan',
            definition: {
                type: 'function',
                function: {
                    name: 'submit_plan',
                    description: '队友向领导提交计划请求审批。高风险变更应先过审。',
                    parameters: {
                        type: 'object',
                        properties: {
                            sender: { type: 'string', description: '提交者名称' },
                            plan: { type: 'string', description: '计划内容' },
                        },
                        required: ['sender', 'plan'],
                    },
                },
            },
            execute: async (args) => {
                return teamManager.submitPlan(args.sender as string, args.plan as string);
            },
        },

        // ─── S10: review_plan ───
        {
            name: 'review_plan',
            definition: {
                type: 'function',
                function: {
                    name: 'review_plan',
                    description: '领导审批队友提交的计划。',
                    parameters: {
                        type: 'object',
                        properties: {
                            request_id: { type: 'string', description: '计划请求 ID' },
                            approve: { type: 'boolean', description: '是否批准' },
                            feedback: { type: 'string', description: '反馈意见（可选）' },
                        },
                        required: ['request_id', 'approve'],
                    },
                },
            },
            execute: async (args) => {
                return teamManager.reviewPlan(
                    args.request_id as string,
                    args.approve as boolean,
                    (args.feedback as string) || '',
                );
            },
        },
    ];
}
