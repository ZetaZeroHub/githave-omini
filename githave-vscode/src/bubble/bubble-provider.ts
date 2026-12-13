import * as vscode from 'vscode';
import * as path from 'path';
import { FMClient, FunctionInfoItem } from '../core/fm-client';
import { LLMAdapter } from '../core/llm-adapter';
import { ContextBuilder } from '../core/context-builder';
import { log, logError } from '../utils/logger';
import { t } from '../utils/i18n';

/**
 * BubbleProvider — 气泡浮窗交互
 * 使用 index/check + function-info 两阶段轻量查询
 * 替代原来的 search 接口（向量搜索太重量级）
 */
export class BubbleProvider implements vscode.HoverProvider {
    private fmClient: FMClient;
    private llmAdapter: LLMAdapter;

    /** 节流 + 缓存 */
    private lastHoverTime = 0;
    private hoverCache = new Map<string, { time: number; result: vscode.Hover | undefined }>();
    private static readonly THROTTLE_MS = 1500;
    private static readonly CACHE_SIZE = 30;
    private static readonly CACHE_TTL = 10000; // 10s

    /** 文件级函数列表缓存（checkIndex 结果） */
    private fileIndexCache = new Map<string, {
        time: number;
        functions: { name: string; package: string; file: string; start_line: number; end_line: number; description: string }[];
    }>();
    private static readonly FILE_CACHE_TTL = 30000; // 30s

    constructor(fmClient: FMClient, llmAdapter: LLMAdapter) {
        this.fmClient = fmClient;
        this.llmAdapter = llmAdapter;
    }

    async provideHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        _token: vscode.CancellationToken,
    ): Promise<vscode.Hover | undefined> {
        const wordRange = document.getWordRangeAtPosition(position);
        if (!wordRange) { return undefined; }

        const word = document.getText(wordRange);
        if (!word || word.length < 2) { return undefined; }

        const cacheKey = [document.uri.toString(), document.version, position.line, word].join('::');
        // ─── 节流 ───
        const now = Date.now();
        if (now - this.lastHoverTime < BubbleProvider.THROTTLE_MS) {
            const cached = this.hoverCache.get(cacheKey);
            if (cached) { return cached.result; }
            return undefined;
        }
        const cached = this.hoverCache.get(cacheKey);
        if (cached && (now - cached.time) < BubbleProvider.CACHE_TTL) {
            return cached.result;
        }
        this.lastHoverTime = now;

        // ─── 函数行判断 ───
        const line = document.lineAt(position.line).text;
        const isFunctionLike = /\b(function|func|def|fn|const|let|var|export|class|interface|type)\b/.test(line)
            || line.includes(`${word}(`)
            || line.includes(`${word} (`)
            || /^\s*(async\s+)?[a-zA-Z_]/.test(line);
        if (!isFunctionLike) { return undefined; }

        const projectDir = ContextBuilder.getWorkspaceRoot();
        if (!projectDir) { return undefined; }

        // 计算相对路径
        const absolutePath = document.uri.fsPath;
        const relativePath = path.relative(projectDir, absolutePath);
        if (relativePath.startsWith('..')) { return undefined; }

        try {
            // ═══════════════════════════════════════
            //  阶段1: checkIndex — 获取文件所有函数
            // ═══════════════════════════════════════
            const fileFuncs = await this.getFileFunctions(projectDir, relativePath);
            if (!fileFuncs || fileFuncs.length === 0) { return undefined; }

            // 按行号匹配光标所在的函数
            const cursorLine = position.line + 1; // VS Code 0-indexed → 1-indexed
            let matchedFunc = fileFuncs.find(f => f.name === word);
            if (!matchedFunc) {
                // 退而求其次：按行号范围匹配
                matchedFunc = fileFuncs.find(f =>
                    cursorLine >= f.start_line && cursorLine <= f.end_line
                );
            }
            if (!matchedFunc) { return undefined; }

            // ═══════════════════════════════════════
            //  阶段2: functionInfo — 获取函数详细元数据
            //  API 返回: { code, message, data: { functions: [...], total: N } }
            // ═══════════════════════════════════════
            let funcDetail: FunctionInfoItem | undefined;
            try {
                const fiParams = {
                    project_dir: projectDir,
                    file_path: relativePath,
                    function_name: matchedFunc.name,
                };
                log('[Bubble] 正在查询函数信息');
                const infoResult = await this.fmClient.functionInfo(fiParams);

                if (infoResult.code === 0 && infoResult.data) {
                    const funcs = infoResult.data.functions || [];
                    log(`[Bubble] ◀ functionInfo 响应: code=0, total=${infoResult.data.total}, functions=${funcs.length}条`);

                    if (funcs.length > 0) {
                        // 精确匹配函数名
                        funcDetail = funcs.find(f => f.name === matchedFunc.name) || funcs[0];
                        log(`[Bubble] ✅ funcDetail: ${funcDetail.name}, complexity=${funcDetail.complexity}, fan_in=${funcDetail.fan_in}, fan_out=${funcDetail.fan_out}, score=${funcDetail.score?.toFixed(2)}`);
                    } else {
                        log(`[Bubble] ⚠️ functionInfo 返回空函数列表`);
                    }
                } else {
                    log(`[Bubble] ⚠️ functionInfo 返回异常: code=${infoResult.code}, message=${infoResult.message}`);
                }
            } catch (err) {
                logError(`[Bubble] ✗ functionInfo 请求失败, 降级使用 checkIndex 数据`, err);
            }

            // ═══════════════════════════════════════
            //  构建丰富的 Hover 卡片
            //  对标参考图的布局风格 + i18n 双语
            // ═══════════════════════════════════════
            const md = new vscode.MarkdownString();
            md.isTrusted = { enabledCommands: ['githave-ai.sendToChat', 'githave-ai.bubbleAnalyze'] };
            md.supportHtml = true;

            const funcName = funcDetail?.name || matchedFunc.name;
            const pkg = funcDetail?.package || matchedFunc.package || '';
            const funcType = funcDetail?.function_type || '';

            // ─── 标题区: 函数名 + 类型标签 ───
            const typeTag = funcType ? `\`${funcType}\`` : '';
            md.appendMarkdown(t('bubble.title', { name: funcName, type: typeTag }) + `\n\n`);

            // ─── 操作链接（置顶） ───
            const sendToChatUri = vscode.Uri.parse(
                `command:githave-ai.sendToChat?${encodeURIComponent(JSON.stringify({ text: t('bubble.analyzeCallChain', { name: funcName }) }))}`
            );
            const analyzeUri = vscode.Uri.parse(
                `command:githave-ai.bubbleAnalyze?${encodeURIComponent(JSON.stringify({ function: funcName, file: relativePath }))}`
            );
            md.appendMarkdown(`[${t('bubble.sendToChat')}](${sendToChatUri}) · [${t('bubble.deepAnalyze')}](${analyzeUri})\n\n`);
            md.appendMarkdown(`---\n\n`);

            // ─── 文件路径 ───
            if (pkg) {
                md.appendMarkdown(`📦 \`${pkg}\`\n\n`);
            } else {
                md.appendMarkdown(`📦 \`${relativePath}\`\n\n`);
            }

            // ─── 行号范围 ───
            const startLine = funcDetail?.start_line || matchedFunc.start_line;
            const endLine = funcDetail?.end_line || matchedFunc.end_line;
            const lines = funcDetail?.lines || (endLine - startLine + 1);
            md.appendMarkdown(t('bubble.lineRange', { start: startLine, end: endLine, lines }) + `\n\n`);

            // ─── 描述 ───
            const rawDesc = funcDetail?.description || matchedFunc.description || '';
            const desc = this.parseDescription(rawDesc);
            if (desc) {
                md.appendMarkdown(`> ${desc}\n\n`);
            }

            // ─── 复杂度指标区 ───
            if (funcDetail) {
                md.appendMarkdown(`---\n\n`);

                const complexity = funcDetail.complexity ?? 0;
                const depth = funcDetail.depth ?? 0;
                md.appendMarkdown(t('bubble.complexity', { value: complexity }));
                md.appendMarkdown(`\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0`);
                md.appendMarkdown(t('bubble.depth', { value: depth }) + `\n\n`);

                const fanIn = funcDetail.fan_in ?? 0;
                const fanOut = funcDetail.fan_out ?? 0;
                md.appendMarkdown(t('bubble.fanIn', { value: fanIn }));
                md.appendMarkdown(`\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0`);
                md.appendMarkdown(t('bubble.fanOut', { value: fanOut }) + `\n\n`);

                const score = funcDetail.score ?? 0;
                md.appendMarkdown(t('bubble.score', { value: score.toFixed(2) }) + `\n\n`);

                // ─── 导入模块 ───
                if (funcDetail.imports && funcDetail.imports.length > 0) {
                    md.appendMarkdown(`---\n\n`);
                    md.appendMarkdown(t('bubble.imports') + `\n\n`);
                    const displayImports = funcDetail.imports.slice(0, 10);
                    md.appendMarkdown(displayImports.map(i => `\`${i}\``).join(', '));
                    if (funcDetail.imports.length > 10) {
                        md.appendMarkdown(t('bubble.andMore', { count: funcDetail.imports.length }));
                    }
                    md.appendMarkdown(`\n\n`);
                }

                // ─── 调用函数 ───
                if (funcDetail.calls && funcDetail.calls.length > 0) {
                    md.appendMarkdown(t('bubble.calls') + `\n\n`);
                    const displayCalls = funcDetail.calls.slice(0, 10);
                    md.appendMarkdown(displayCalls.map(c => `\`${c}\``).join(', '));
                    if (funcDetail.calls.length > 10) {
                        md.appendMarkdown(t('bubble.andMore', { count: funcDetail.calls.length }));
                    }
                    md.appendMarkdown(`\n\n`);
                }
            }

            // ─── 同文件函数提示 ───
            if (fileFuncs.length > 1) {
                md.appendMarkdown(`---\n\n`);
                md.appendMarkdown(t('bubble.sameFuncCount', { count: fileFuncs.length }) + `\n\n`);
            }

            const hover = new vscode.Hover(md, wordRange);

            // 写入缓存
            if (this.hoverCache.size >= BubbleProvider.CACHE_SIZE) {
                const firstKey = this.hoverCache.keys().next().value;
                if (firstKey) { this.hoverCache.delete(firstKey); }
            }
            this.hoverCache.set(cacheKey, { time: Date.now(), result: hover });

            return hover;

        } catch (err) {
            logError('[Bubble] hover error', err);
            this.hoverCache.set(cacheKey, { time: Date.now(), result: undefined });
            return undefined;
        }
    }

    /**
     * 获取文件的所有函数列表（带 30s 缓存）
     * 使用 /api/index/check，SQLite 直查，秒级
     */
    private async getFileFunctions(
        projectDir: string,
        relativePath: string,
    ): Promise<{ name: string; package: string; file: string; start_line: number; end_line: number; description: string }[]> {
        const cacheKey = `${projectDir}::${relativePath}`;
        const now = Date.now();

        // 检查文件级缓存
        const cached = this.fileIndexCache.get(cacheKey);
        if (cached && (now - cached.time) < BubbleProvider.FILE_CACHE_TTL) {
            log(`[Bubble] 文件函数缓存命中: ${relativePath} (${cached.functions.length} 个函数)`);
            return cached.functions;
        }

        log(`[Bubble] 查询文件索引: ${relativePath}`);
        const result = await this.fmClient.checkIndex({
            project_dir: projectDir,
            relative_dir: relativePath,
        });

        if (result.code !== 0 || !result.data) { return []; }

        // 提取该文件的函数列表
        const allFuncs: { name: string; package: string; file: string; start_line: number; end_line: number; description: string }[] = [];
        if (result.data.functions) {
            for (const [_file, funcs] of Object.entries(result.data.functions)) {
                for (const f of funcs) {
                    allFuncs.push(f);
                }
            }
        }

        // 写入缓存
        if (this.fileIndexCache.size >= BubbleProvider.CACHE_SIZE) {
            const firstKey = this.fileIndexCache.keys().next().value;
            if (firstKey) { this.fileIndexCache.delete(firstKey); }
        }
        this.fileIndexCache.set(cacheKey, { time: now, functions: allFuncs });

        log(`[Bubble] 文件索引结果: ${relativePath} → ${allFuncs.length} 个函数`);
        return allFuncs;
    }

    /**
     * 解析 description — 可能是纯文本或 JSON 格式
     */
    private parseDescription(raw: string): string {
        if (!raw) { return ''; }
        try {
            const parsed = JSON.parse(raw);
            if (parsed.description) { return parsed.description; }
            return raw;
        } catch {
            return raw.substring(0, 300);
        }
    }
}

/**
 * 注册右键菜单的气泡分析命令
 */
export function registerBubbleCommands(
    context: vscode.ExtensionContext,
    fmClient: FMClient,
    llmAdapter: LLMAdapter,
    injectToChat: (text: string) => void,
) {
    const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    // 注册气泡分析命令（深入分析 — 调用 LLM）
    context.subscriptions.push(
        vscode.commands.registerCommand('githave-ai.bubbleAnalyze', async (args?: { function?: string; file?: string }) => {
            const editor = vscode.window.activeTextEditor;
            const projectDir = ContextBuilder.getWorkspaceRoot();
            if (!projectDir || (!editor && !args?.file)) {
                void vscode.window.showWarningMessage('请先打开工作区并选择文件。');
                return;
            }
            const file = typeof args?.file === 'string' ? args.file : editor?.document.uri.fsPath || '';
            const relativePath = path.relative(projectDir, path.resolve(projectDir, file)).split(path.sep).join('/');
            if (!relativePath || relativePath === '..' || relativePath.startsWith('../') || path.isAbsolute(relativePath)) {
                void vscode.window.showWarningMessage('请选择当前工作区中的文件。');
                return;
            }
            let functionName = args?.function;
            if (!args?.file && editor && !functionName) {
                const range = editor.selection.isEmpty
                    ? editor.document.getWordRangeAtPosition(editor.selection.active) : editor.selection;
                const selected = range ? editor.document.getText(range).trim() : '';
                if (/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(selected)) { functionName = selected; }
            }
            const targetText = functionName || relativePath;

            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: t('commands.analyzing', { name: targetText }),
                cancellable: true,
            }, async (progress, token) => {
                try {
                    // 用 function-info 获取详细信息（轻量）
                    const funcInfo = await fmClient.functionInfo({
                        project_dir: projectDir,
                        file_path: relativePath,
                        function_name: functionName,
                    });

                    if (token.isCancellationRequested) { return; }

                    if (!funcInfo.data?.functions?.length) {
                        void vscode.window.showWarningMessage('没有可分析的函数，请先构建或更新代码索引。');
                        return;
                    }
                    // 使用 LLM 进行深度分析
                    const context = JSON.stringify(funcInfo.data, null, 2);
                    const response = await llmAdapter.chat([
                        {
                            role: 'system',
                            content: '你是代码分析助手。请简洁地分析给出的代码函数，包括：1) 功能概述 2) 关键逻辑 3) 潜在问题。用中文回答。',
                        },
                        {
                            role: 'user',
                            content: `请分析以下函数 "${targetText}":\n\n${context}`,
                        },
                    ]);

                    if (token.isCancellationRequested) { return; }
                    // 显示分析结果
                    const panel = vscode.window.createWebviewPanel(
                        'githaveBubble',
                        `🫧 ${targetText}`,
                        vscode.ViewColumn.Beside,
                        { enableScripts: false },
                    );

                    panel.webview.html = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
body { font-family: var(--vscode-font-family, sans-serif); padding: 16px; color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); line-height: 1.6; }
h1 { font-size: 18px; margin-bottom: 12px; }
pre { background: rgba(128,128,128,0.1); padding: 12px; border-radius: 4px; overflow-x: auto; }
code { font-family: var(--vscode-editor-font-family, monospace); font-size: 13px; }
</style>
</head>
<body>
<h1>${escapeHtml(targetText)}</h1>
<div>${escapeHtml(response.content || '').replace(/\n/g, '<br>')}</div>
</body>
</html>`;

                } catch (err) {
                    logError('Bubble analyze error', err);
                    vscode.window.showErrorMessage(t('commands.analyzeFailed', { error: err instanceof Error ? err.message : String(err) }));
                }
            });
        })
    );

    // 注册发送到聊天命令
    context.subscriptions.push(
        vscode.commands.registerCommand('githave-ai.sendToChat', (args?: { text?: string }) => {
            const editor = vscode.window.activeTextEditor;
            let text: string;

            if (args?.text) {
                text = args.text;
            } else if (editor && !editor.selection.isEmpty) {
                text = editor.document.getText(editor.selection);
            } else {
                vscode.window.showWarningMessage(t('commands.selectCodeFirst'));
                return;
            }

            injectToChat(text);
        })
    );
}
