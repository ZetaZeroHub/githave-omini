import * as fs from 'fs';
import * as path from 'path';
import type { ToolHandler } from './tool-registry';
import { log } from '../utils/logger';

/**
 * 邮箱消息结构
 */
export interface MailMessage {
    type: string;
    from: string;
    content: string;
    timestamp: number;
    request_id?: string;
    approve?: boolean;
    [key: string]: unknown;
}

/**
 * MessageBus — JSONL 收件箱消息总线 (S09)
 *
 * 核心理念: "队友之间通过邮箱异步通信"
 *
 * 设计:
 *   - 写入: append-only（追加一行 JSON 到目标收件箱文件）
 *   - 读取: drain-on-read（读取全部消息并清空文件）
 *   - 格式: JSONL（每行一个 JSON 对象）
 *   - 文件: .githave/team/inbox/{name}.jsonl
 */
export class MessageBus {
    private inboxDir: string;

    constructor(inboxDir: string) {
        this.inboxDir = inboxDir;
        if (!fs.existsSync(inboxDir)) {
            fs.mkdirSync(inboxDir, { recursive: true });
        }
        log(`[MessageBus] 初始化, inbox=${inboxDir}`);
    }

    /**
     * 发送消息（追加到目标收件箱）
     */
    send(sender: string, to: string, content: string, msgType: string = 'message', extra?: Record<string, unknown>): void {
        const msg: MailMessage = {
            type: msgType,
            from: sender,
            content,
            timestamp: Date.now(),
            ...extra,
        };
        if (typeof to !== 'string' || !/^[\p{L}\p{N}_-]{1,64}$/u.test(to)) { throw new Error('成员名称无效。'); }
        const filePath = path.join(this.inboxDir, `${to}.jsonl`);
        fs.appendFileSync(filePath, JSON.stringify(msg) + '\n');
        log(`[MessageBus] 📤 ${sender} → ${to}: [${msgType}]`);
    }

    /**
     * 读取并清空收件箱（drain-on-read）
     */
    readInbox(name: string): MailMessage[] {
        if (typeof name !== 'string' || !/^[\p{L}\p{N}_-]{1,64}$/u.test(name)) { throw new Error('成员名称无效。'); }
        const filePath = path.join(this.inboxDir, `${name}.jsonl`);
        if (!fs.existsSync(filePath)) {
            return [];
        }
        const text = fs.readFileSync(filePath, 'utf-8').trim();
        if (!text) { return []; }

        const messages: MailMessage[] = text.split('\n')
            .filter(line => line.trim())
            .map(line => JSON.parse(line) as MailMessage);

        // drain: 清空文件
        fs.writeFileSync(filePath, '');
        log(`[MessageBus] 📬 ${name} 收件箱: 读取 ${messages.length} 条, 已清空`);
        return messages;
    }

    /**
     * 读取收件箱（格式化为字符串）
     */
    readInboxFormatted(name: string): string {
        const msgs = this.readInbox(name);
        if (msgs.length === 0) {
            return '(收件箱为空)';
        }
        return JSON.stringify(msgs, null, 2);
    }

    /**
     * 广播消息给多个成员
     */
    broadcast(sender: string, members: string[], content: string): void {
        for (const name of members) {
            if (name !== sender) {
                this.send(sender, name, content, 'broadcast');
            }
        }
        log(`[MessageBus] 📢 ${sender} 广播给 ${members.length - 1} 个成员`);
    }
}

/**
 * 创建邮箱工具 handlers (S09)
 */
export function createMessageBusHandlers(bus: MessageBus): ToolHandler[] {
    return [
        {
            name: 'send_message',
            definition: {
                type: 'function',
                function: {
                    name: 'send_message',
                    description: '向团队成员发送消息。消息会追加到对方的收件箱中。',
                    parameters: {
                        type: 'object',
                        properties: {
                            from: { type: 'string', description: '发送者名称' },
                            to: { type: 'string', description: '接收者名称' },
                            content: { type: 'string', description: '消息内容' },
                        },
                        required: ['from', 'to', 'content'],
                    },
                },
            },
            execute: async (args) => {
                bus.send(args.from as string, args.to as string, args.content as string);
                return `消息已发送: ${args.from} → ${args.to}`;
            },
        },
        {
            name: 'read_inbox',
            definition: {
                type: 'function',
                function: {
                    name: 'read_inbox',
                    description: '读取指定成员的收件箱（读后清空）。',
                    parameters: {
                        type: 'object',
                        properties: {
                            name: { type: 'string', description: '成员名称' },
                        },
                        required: ['name'],
                    },
                },
            },
            execute: async (args) => {
                return bus.readInboxFormatted(args.name as string);
            },
        },
        {
            name: 'broadcast',
            definition: {
                type: 'function',
                function: {
                    name: 'broadcast',
                    description: '广播消息给所有团队成员（排除发送者自己）。',
                    parameters: {
                        type: 'object',
                        properties: {
                            from: { type: 'string', description: '发送者名称' },
                            members: {
                                type: 'array',
                                items: { type: 'string' },
                                description: '所有成员名称列表',
                            },
                            content: { type: 'string', description: '广播内容' },
                        },
                        required: ['from', 'members', 'content'],
                    },
                },
            },
            execute: async (args) => {
                bus.broadcast(args.from as string, args.members as string[], args.content as string);
                return `广播已发送: ${args.from} → ${(args.members as string[]).length - 1} 个成员`;
            },
        },
    ];
}
