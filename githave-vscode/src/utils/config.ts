import * as vscode from 'vscode';
import { createHash } from 'node:crypto';

let secrets: vscode.SecretStorage | undefined;

export function useSecrets(storage: vscode.SecretStorage): void {
    secrets = storage;
}

function secretName(kind: 'llm' | 'fm'): string {
    const endpoint = kind === 'fm' ? getFMBaseUrl() : getLLMConfig().apiEndpoint;
    return 'githave.' + kind + '.' + createHash('sha256').update(endpoint).digest('hex');
}

export async function readCredential(kind: 'llm' | 'fm'): Promise<string> {
    const stored = await secrets?.get(secretName(kind));
    if (stored !== undefined) { return stored; }
    return kind === 'llm' ? getLLMConfig().apiKey : '';
}

export async function editCredential(kind: 'llm' | 'fm'): Promise<void> {
    if (!secrets) { return; }
    const key = secretName(kind);
    const result = await vscode.window.showInputBox({
        password: true,
        title: kind === 'fm' ? 'FlashMemory 访问令牌' : '模型服务密钥',
        prompt: '保存在 VS Code 密钥存储中，仅用于当前服务地址。留空并确认可停用该凭据。'
    });
    if (result === undefined) { return; }
    await secrets.store(key, result.trim());
    void vscode.window.showInformationMessage(result.trim() ? '凭据已保存。' : '已停用当前地址的凭据。');
}


export interface LLMConfig {
    provider: 'dashscope' | 'openai' | 'ollama' | 'custom';
    apiEndpoint: string;
    apiKey: string;
    model: string;
    maxTokens: number;
}

export interface FMConfig {
    host: string;
    port: number;
    username: string;
    password: string;
}

export function getLLMConfig(): LLMConfig {
    const config = vscode.workspace.getConfiguration('githave-ai.llm');
    return {
        provider: config.get<'dashscope' | 'openai' | 'ollama' | 'custom'>('provider', 'dashscope'),
        apiEndpoint: config.get<string>('apiEndpoint', 'https://dashscope.aliyuncs.com/compatible-mode/v1'),
        apiKey: config.inspect<string>('apiKey')?.globalValue || '',
        model: config.get<string>('model', 'qwen-plus'),
        maxTokens: config.get<number>('maxTokens', 4096),
    };
}

export function getFMConfig(): FMConfig {
    const config = vscode.workspace.getConfiguration('githave-ai.fm');
    return {
        host: config.get<string>('host', 'localhost'),
        port: config.get<number>('port', 5532),
        username: config.get<string>('username', ''),
        password: config.get<string>('password', ''),
    };
}

export function getFMBaseUrl(): string {
    const fm = getFMConfig();
    const host = fm.host === '::1' ? '[::1]' : fm.host;
    if ((!/^[a-zA-Z0-9.-]+$/.test(host) && host !== '[::1]') ||
        !Number.isInteger(fm.port) || fm.port < 1 || fm.port > 65535) {
        throw new Error('FlashMemory 地址或端口无效。');
    }
    return `http://${host}:${fm.port}`;
}

export function getDefaultChatMode(): 'act' | 'plan' {
    const config = vscode.workspace.getConfiguration('githave-ai.chat');
    return config.get<'act' | 'plan'>('defaultMode', 'act');
}
