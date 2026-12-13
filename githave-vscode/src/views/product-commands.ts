import * as vscode from 'vscode';
import type { FMClient } from '../core/fm-client';
import type { SkillLoader } from '../core/skill-loader';
import { createBuiltinSkills } from '../core/skill-loader';
import { editCredential } from '../utils/config';

const links = [
    { label: 'GitHave 门户', description: 'IDE 使用指南', url: 'https://githave.com/home#ide' },
    { label: '版本与下载', description: 'GitHub Releases', url: 'https://github.com/ZetaZeroHub/githave-omini/releases' },
    { label: 'FlashMemory', description: '索引与搜索服务', url: 'https://github.com/ZetaZeroHub/FlashMemory' },
    { label: 'MCP 服务接入', description: 'Python stdio 入口', url: 'https://github.com/ZetaZeroHub/FlashMemory/blob/master/pip-package/flashmemory/mcp_server.py' },
];

export function registerProductCommands(context: vscode.ExtensionContext, fm: FMClient, skills: SkillLoader): void {
    const register = (id: string, run: () => unknown) =>
        context.subscriptions.push(vscode.commands.registerCommand('githave-ai.' + id, run));
    register('resources', async () => {
        const choice = await vscode.window.showQuickPick([
            { label: '查看内置 Skill', description: '打开技能全文', command: 'githave-ai.skills' },
            { label: '查看 MCP 工具', description: '从 FlashMemory 读取工具声明', command: 'githave-ai.mcpTools' },
            { label: '连接设置', description: 'FlashMemory 与模型服务', command: 'workbench.action.openSettings' },
            ...links,
        ], { title: 'GitHave AI ' + context.extension.packageJSON.version });
        if (!choice) { return; }
        if ('url' in choice) {
            if (!await vscode.env.openExternal(vscode.Uri.parse(choice.url))) {
                void vscode.window.showWarningMessage('无法打开链接，请检查默认浏览器。');
            }
        } else if (choice.command === 'workbench.action.openSettings') {
            await vscode.commands.executeCommand(choice.command, '@ext:' + context.extension.id);
        } else {
            await vscode.commands.executeCommand(choice.command);
        }
    });
    register('skills', async () => {
        const choice = await vscode.window.showQuickPick(
            createBuiltinSkills().map(({ name, description }) => ({ label: name, description })),
            { title: 'GitHave 内置 Skill', placeHolder: '选择一项查看完整说明，无需调用模型' }
        );
        if (choice) {
            const doc = await vscode.workspace.openTextDocument({
                language: 'markdown', content: skills.getContent(choice.label),
            });
            await vscode.window.showTextDocument(doc, { preview: true });
        }
    });
    register('mcpTools', async () => {
        try {
            const entries = await fm.mcpTools();
            if (!entries.length) {
                void vscode.window.showInformationMessage('FlashMemory 暂未提供工具声明。');
                return;
            }
            const doc = await vscode.workspace.openTextDocument({
                language: 'plaintext',
                content: ['FlashMemory · MCP 工具声明（只读）', ...entries.map(t => t.name + '\n' + t.description)].join('\n\n'),
            });
            await vscode.window.showTextDocument(doc, { preview: true });
        } catch {
            const action = await vscode.window.showWarningMessage(
                '无法读取 MCP 工具声明。请检查 FlashMemory 端口、访问令牌与服务版本。', '连接设置'
            );
            if (action) { await vscode.commands.executeCommand('workbench.action.openSettings', 'githave-ai.fm'); }
        }
    });
    register('setApiKey', () => editCredential('llm'));
    register('setFmToken', () => editCredential('fm'));
}
