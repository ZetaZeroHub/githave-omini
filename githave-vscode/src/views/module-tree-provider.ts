import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { FMClient, IndexFunctionItem } from '../core/fm-client';
import { ContextBuilder } from '../core/context-builder';
import { log, logError } from '../utils/logger';
import { t } from '../utils/i18n';

// ─── 排除的目录和文件 ───
const IGNORED_DIRS = new Set([
    '.git', '.svn', '.hg', 'node_modules', '__pycache__', '.vscode',
    '.idea', '.DS_Store', 'dist', 'build', '.next', '.nuxt',
    'vendor', 'target', '.gradle', '.cache', 'coverage',
    '.eggs', '*.egg-info', '.tox', '.mypy_cache',
]);
const IGNORED_EXTENSIONS = new Set([
    '.pyc', '.pyo', '.class', '.o', '.so', '.dylib',
    '.exe', '.dll', '.lock', '.sum',
]);

/**
 * 模块树节点类型
 */
type TreeNodeType = 'root' | 'folder' | 'file' | 'function';

/**
 * 模块树节点
 */
export class ModuleTreeItem extends vscode.TreeItem {
    public readonly nodeType: TreeNodeType;
    public readonly relativePath: string;
    public readonly absolutePath: string;
    public readonly funcName?: string;

    constructor(
        label: string,
        nodeType: TreeNodeType,
        relativePath: string,
        absolutePath: string,
        collapsibleState: vscode.TreeItemCollapsibleState,
        funcName?: string,
    ) {
        super(label, collapsibleState);
        this.nodeType = nodeType;
        this.relativePath = relativePath;
        this.absolutePath = absolutePath;
        this.funcName = funcName;
        this.contextValue = nodeType;

        // 图标
        switch (nodeType) {
            case 'root':
                this.iconPath = new vscode.ThemeIcon('repo');
                break;
            case 'folder':
                this.iconPath = new vscode.ThemeIcon('folder');
                break;
            case 'file':
                this.iconPath = new vscode.ThemeIcon('file-code');
                break;
            case 'function':
                this.iconPath = new vscode.ThemeIcon('symbol-function');
                break;
        }
    }
}

/**
 * ModuleTreeProvider — 原生文件系统遍历 + API 懒加载 tooltip
 *
 * 渲染逻辑: fs.readdir 遍历工作区目录（不调 API）
 * tooltip: resolveTreeItem 中 hover 时调 check / function-info API
 */
export class ModuleTreeProvider implements vscode.TreeDataProvider<ModuleTreeItem> {
    private fmClient: FMClient;
    private _onDidChangeTreeData = new vscode.EventEmitter<ModuleTreeItem | undefined>();
    readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

    // tooltip 缓存（避免重复 API 调用）
    private tooltipCache = new Map<string, { time: number; md: vscode.MarkdownString }>();
    private static readonly TOOLTIP_CACHE_TTL = 60000; // 60s

    constructor(fmClient: FMClient) {
        this.fmClient = fmClient;
    }

    refresh(): void {
        this.tooltipCache.clear();
        this._onDidChangeTreeData.fire(undefined);
        log('[ModuleTree] 🔄 refresh');
    }

    getTreeItem(element: ModuleTreeItem): vscode.TreeItem {
        return element;
    }

    // ═══════════════════════════════════════════
    //  getChildren — 纯文件系统遍历
    // ═══════════════════════════════════════════

    async getChildren(element?: ModuleTreeItem): Promise<ModuleTreeItem[]> {
        const projectDir = ContextBuilder.getWorkspaceRoot();
        if (!projectDir) { return []; }

        // ─── 文件节点展开 → 加载函数列表 ───
        if (element && element.nodeType === 'file') {
            return this.getFileFunctions(projectDir, element);
        }

        // ─── 目录节点展开 → fs.readdir 遍历 ───
        const dirPath = element ? element.absolutePath : projectDir;
        const parentRelative = element ? element.relativePath : '';

        try {
            const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
            const items: ModuleTreeItem[] = [];

            // 分离目录和文件
            const folders: fs.Dirent[] = [];
            const files: fs.Dirent[] = [];

            for (const entry of entries) {
                // 跳过隐藏文件和忽略列表
                if (entry.name.startsWith('.') && IGNORED_DIRS.has(entry.name)) { continue; }
                if (IGNORED_DIRS.has(entry.name)) { continue; }

                if (entry.isDirectory()) {
                    folders.push(entry);
                } else if (entry.isFile()) {
                    const ext = path.extname(entry.name).toLowerCase();
                    if (IGNORED_EXTENSIONS.has(ext)) { continue; }
                    files.push(entry);
                }
            }

            // 按名称排序
            folders.sort((a, b) => a.name.localeCompare(b.name));
            files.sort((a, b) => a.name.localeCompare(b.name));

            // 先目录
            for (const folder of folders) {
                const relPath = parentRelative ? `${parentRelative}/${folder.name}` : folder.name;
                const absPath = path.join(dirPath, folder.name);
                const item = new ModuleTreeItem(
                    folder.name,
                    'folder',
                    relPath,
                    absPath,
                    vscode.TreeItemCollapsibleState.Collapsed,
                );
                items.push(item);
            }

            // 再文件（可展开，点击也能打开）
            for (const file of files) {
                const relPath = parentRelative ? `${parentRelative}/${file.name}` : file.name;
                const absPath = path.join(dirPath, file.name);
                const item = new ModuleTreeItem(
                    file.name,
                    'file',
                    relPath,
                    absPath,
                    vscode.TreeItemCollapsibleState.Collapsed, // 可展开函数列表
                );
                // 点击打开文件
                item.command = {
                    command: 'vscode.open',
                    title: t('tree.openFunc'),
                    arguments: [vscode.Uri.file(absPath)],
                };
                items.push(item);
            }

            return items;
        } catch (err) {
            logError(`[ModuleTree] readdir failed: ${dirPath}`, err);
            return [];
        }
    }

    // ─── 文件展开 → 函数列表 ───

    private async getFileFunctions(projectDir: string, fileItem: ModuleTreeItem): Promise<ModuleTreeItem[]> {
        // Step 1: 收集 check API 的函数描述（作为补充）
        const checkDescMap = new Map<string, string>();
        try {
            const dirPath = path.dirname(fileItem.relativePath);
            const isRootFile = dirPath === '.' || dirPath === '';
            const checkResult = await this.fmClient.checkIndex({
                project_dir: projectDir,
                relative_dir: isRootFile ? undefined : dirPath,
            });
            if (checkResult.code === 0 && checkResult.data?.functions) {
                for (const [fp, funcs] of Object.entries(checkResult.data.functions)) {
                    if (fp === fileItem.relativePath || fp === String(fileItem.label)) {
                        for (const f of funcs) {
                            if (f.description) { checkDescMap.set(f.name, f.description); }
                        }
                        break;
                    }
                }
            }
        } catch (err) {
            log(`[ModuleTree] check for func descs failed: ${err}`);
        }

        // Step 2: function-info API 获取完整元数据
        try {
            const result = await this.fmClient.functionInfo({
                project_dir: projectDir,
                file_path: fileItem.relativePath,
            });

            if (result.code === 0 && result.data && result.data.functions.length > 0) {
                return result.data.functions.map(func => {
                    const lines = func.end_line - func.start_line + 1;
                    const item = new ModuleTreeItem(
                        func.name,
                        'function',
                        fileItem.relativePath,
                        fileItem.absolutePath,
                        vscode.TreeItemCollapsibleState.None,
                        func.name,
                    );
                    item.description = `L${func.start_line}-${func.end_line} (${lines} ${t('tree.lines')})`;
                    item.command = {
                        command: 'vscode.open',
                        title: t('tree.openFunc'),
                        arguments: [
                            vscode.Uri.file(fileItem.absolutePath),
                            { selection: new vscode.Range(func.start_line - 1, 0, func.start_line - 1, 0) },
                        ],
                    };
                    // 合并描述：function-info 优先，不足用 check 补充
                    item.tooltip = this.buildFunctionTooltip(func, checkDescMap.get(func.name));
                    return item;
                });
            }

            return [];
        } catch (err) {
            log(`[ModuleTree] function-info failed for ${fileItem.relativePath}: ${err}`);
            return [];
        }
    }

    /** 函数 tooltip — 含完整元数据 + 描述 + 执行流程 */
    private buildFunctionTooltip(func: IndexFunctionItem, checkDesc?: string): vscode.MarkdownString {
        const md = this.createScrollableMd();

        const lines = func.end_line - func.start_line + 1;
        md.appendMarkdown(`🔧 **${func.name}** · ${t('bubble.lineRange', { start: func.start_line, end: func.end_line, lines })}\n\n`);

        // 操作链接
        const sendUri = vscode.Uri.parse(
            `command:githave-ai.sendToChat?${encodeURIComponent(JSON.stringify({ text: t('bubble.analyzeCallChain', { name: func.name }) }))}`
        );
        const analyzeUri = vscode.Uri.parse(
            `command:githave-ai.bubbleAnalyze?${encodeURIComponent(JSON.stringify({ function: func.name, file: func.file }))}`
        );
        md.appendMarkdown(`[${t('bubble.sendToChat')}](${sendUri}) · [${t('bubble.deepAnalyze')}](${analyzeUri})\n\n`);

        if (func.package) {
            md.appendMarkdown(`📦 \`${func.package}\`\n\n`);
        }

        // 元数据指标
        const metrics: string[] = [];
        if (func.complexity !== undefined && func.complexity > 0) { metrics.push(t('bubble.complexity', { value: func.complexity })); }
        if (func.depth !== undefined && func.depth > 0) { metrics.push(t('bubble.depth', { value: func.depth })); }
        if (func.fan_in !== undefined) { metrics.push(t('bubble.fanIn', { value: func.fan_in })); }
        if (func.fan_out !== undefined) { metrics.push(t('bubble.fanOut', { value: func.fan_out })); }
        if (func.score !== undefined && func.score > 0) { metrics.push(t('bubble.score', { value: func.score })); }
        if (metrics.length > 0) {
            md.appendMarkdown(metrics.join(' · ') + '\n\n');
        }

        // 导入模块
        if (func.imports && func.imports.length > 0) {
            md.appendMarkdown(`${t('bubble.imports')} ${func.imports.slice(0, 8).map(i => `\`${i}\``).join(', ')}`);
            if (func.imports.length > 8) { md.appendMarkdown(` ${t('bubble.andMore', { count: func.imports.length - 8 })}`); }
            md.appendMarkdown('\n\n');
        }

        // 调用函数
        if (func.calls && func.calls.length > 0) {
            md.appendMarkdown(`${t('bubble.calls')} ${func.calls.slice(0, 8).map(c => `\`${c}\``).join(', ')}`);
            if (func.calls.length > 8) { md.appendMarkdown(` ${t('bubble.andMore', { count: func.calls.length - 8 })}`); }
            md.appendMarkdown('\n\n');
        }

        // 描述 + 执行流程（优先用 function-info 的，不足时用 check 的）
        const rawDesc = func.description || checkDesc || '';
        const { description, process } = this.parseDescriptionFull(rawDesc);
        if (description) {
            md.appendMarkdown(`> ${description}\n\n`);
        }
        if (process && process.length > 0) {
            md.appendMarkdown(`**${t('bubble.process')}**\n\n`);
            for (let i = 0; i < process.length; i++) {
                md.appendMarkdown(`${i + 1}. ${process[i]}\n`);
            }
            md.appendMarkdown('\n');
        }

        return this.finalizeMd(md);
    }

    // ═══════════════════════════════════════════
    //  resolveTreeItem — hover 时懒加载 tooltip
    // ═══════════════════════════════════════════

    async resolveTreeItem(
        item: ModuleTreeItem,
        _element: ModuleTreeItem,
        _token: vscode.CancellationToken,
    ): Promise<ModuleTreeItem> {
        const cacheKey = `${item.nodeType}::${item.relativePath}`;
        const now = Date.now();

        // 命中缓存
        const cached = this.tooltipCache.get(cacheKey);
        if (cached && (now - cached.time) < ModuleTreeProvider.TOOLTIP_CACHE_TTL) {
            item.tooltip = cached.md;
            return item;
        }

        try {
            if (item.nodeType === 'folder') {
                item.tooltip = await this.loadFolderTooltip(item);
            } else if (item.nodeType === 'file') {
                item.tooltip = await this.loadFileTooltip(item);
            }

            // 写入缓存
            if (item.tooltip instanceof vscode.MarkdownString) {
                this.tooltipCache.set(cacheKey, { time: now, md: item.tooltip });
            }
        } catch (err) {
            logError(`[ModuleTree] resolveTreeItem failed: ${item.relativePath}`, err);
            item.tooltip = `${item.relativePath}`;
        }

        return item;
    }

    // ═══════════════════════════════════════════
    //  Tooltip 加载器
    // ═══════════════════════════════════════════

    /** 文件夹 tooltip: 调用 check API 获取模块描述 */
    private async loadFolderTooltip(item: ModuleTreeItem): Promise<vscode.MarkdownString> {
        const md = this.createScrollableMd();

        md.appendMarkdown(`📁 **${item.label}** · \`${item.relativePath}\`\n\n`);

        // 操作链接
        const sendUri = vscode.Uri.parse(
            `command:githave-ai.sendToChat?${encodeURIComponent(JSON.stringify({ text: `Analyze module: ${item.relativePath}` }))}`
        );
        md.appendMarkdown(`[${t('bubble.sendToChat')}](${sendUri})\n\n`);

        // 调用 check API
        const projectDir = ContextBuilder.getWorkspaceRoot();
        if (projectDir) {
            try {
                // 对根层级目录：用不传 relative_dir 的方式查，从 modules['root'] 找匹配项
                // 对子层级目录：传 relative_dir，从 modules['current'] 找
                const parentDir = path.dirname(item.relativePath);
                const isRootChild = parentDir === '.' || parentDir === '';

                const result = await this.fmClient.checkIndex({
                    project_dir: projectDir,
                    relative_dir: isRootChild ? undefined : item.relativePath,
                });

                if (result.code === 0 && result.data) {
                    const d = result.data;
                    md.appendMarkdown(`📊 ${t('tree.filesAndFuncs', { files: d.total_file_count, funcs: d.total_function_count })}\n\n`);

                    // 根层级：从 modules['root'] 找匹配目录
                    // 子层级：从 modules['current'] 找自身描述
                    let desc = '';
                    if (isRootChild) {
                        const rootMods = d.modules?.['root'] || [];
                        const matched = rootMods.find(m => m.path === item.relativePath || m.name === item.label);
                        if (matched?.description) {
                            desc = matched.description;
                        }
                    } else {
                        const currentMods = d.modules?.['current'] || [];
                        for (const mod of currentMods) {
                            if (mod.description) { desc = mod.description; break; }
                        }
                    }

                    if (desc) {
                        md.appendMarkdown(`> ${this.parseDescription(desc)}\n\n`);
                    }
                }
            } catch (err) {
                log(`[ModuleTree] check API failed for ${item.relativePath}: ${err}`);
            }
        }

        return this.finalizeMd(md);
    }

    /** 文件 tooltip: check API(文件描述+函数描述) + function-info API(元数据) */
    private async loadFileTooltip(item: ModuleTreeItem): Promise<vscode.MarkdownString> {
        const md = this.createScrollableMd();

        md.appendMarkdown(`📄 **${item.label}** · \`${item.relativePath}\`\n\n`);

        // 操作链接
        const sendUri = vscode.Uri.parse(
            `command:githave-ai.sendToChat?${encodeURIComponent(JSON.stringify({ text: `Analyze file: ${item.relativePath}` }))}`
        );
        const analyzeUri = vscode.Uri.parse(
            `command:githave-ai.bubbleAnalyze?${encodeURIComponent(JSON.stringify({ file: item.relativePath }))}`
        );
        md.appendMarkdown(`[${t('bubble.sendToChat')}](${sendUri}) · [${t('bubble.deepAnalyze')}](${analyzeUri})\n\n`);

        const projectDir = ContextBuilder.getWorkspaceRoot();
        if (!projectDir) { return md; }

        // ─── Step 1: check API 获取文件描述 + 函数描述映射 ───
        const checkDescMap = new Map<string, string>(); // funcName → description
        let fileDesc = '';
        try {
            const dirPath = path.dirname(item.relativePath);
            const isRootFile = dirPath === '.' || dirPath === '';
            const result = await this.fmClient.checkIndex({
                project_dir: projectDir,
                relative_dir: isRootFile ? undefined : dirPath,
            });

            if (result.code === 0 && result.data) {
                // 从 modules 中找文件描述
                const moduleKey = isRootFile ? 'root' : dirPath;
                const mods = result.data.modules?.[moduleKey] || [];
                const fileMod = mods.find(m => m.path === item.relativePath || m.name === String(item.label));
                if (fileMod?.description) {
                    fileDesc = fileMod.description;
                }

                // 从 functions 中收集各函数描述
                if (result.data.functions) {
                    for (const [fp, funcs] of Object.entries(result.data.functions)) {
                        if (fp === item.relativePath || fp === String(item.label)) {
                            for (const f of funcs) {
                                if (f.description) {
                                    checkDescMap.set(f.name, f.description);
                                }
                            }
                            break;
                        }
                    }
                }
            }
        } catch (err) {
            log(`[ModuleTree] check API for file tooltip failed: ${err}`);
        }

        // 文件描述
        if (fileDesc) {
            md.appendMarkdown(`> ${this.parseDescription(fileDesc)}\n\n`);
        }

        // ─── Step 2: function-info API 获取完整元数据 ───
        try {
            const result = await this.fmClient.functionInfo({
                project_dir: projectDir,
                file_path: item.relativePath,
            });

            if (result.code === 0 && result.data && result.data.functions.length > 0) {
                const funcs = result.data.functions;
                md.appendMarkdown(`**${t('tree.funcList')}** (${funcs.length})\n\n`);

                for (const func of funcs) {
                    const lines = func.end_line - func.start_line + 1;
                    md.appendMarkdown(`---\n\n`);
                    md.appendMarkdown(`🔧 **${func.name}** · ${t('bubble.lineRange', { start: func.start_line, end: func.end_line, lines })}\n\n`);

                    // 元数据
                    const metrics: string[] = [];
                    if (func.complexity !== undefined && func.complexity > 0) { metrics.push(t('bubble.complexity', { value: func.complexity })); }
                    if (func.depth !== undefined && func.depth > 0) { metrics.push(t('bubble.depth', { value: func.depth })); }
                    if (func.fan_in !== undefined) { metrics.push(t('bubble.fanIn', { value: func.fan_in })); }
                    if (func.fan_out !== undefined) { metrics.push(t('bubble.fanOut', { value: func.fan_out })); }
                    if (func.score !== undefined && func.score > 0) { metrics.push(t('bubble.score', { value: func.score })); }
                    if (metrics.length > 0) {
                        md.appendMarkdown(metrics.join(' · ') + '\n\n');
                    }

                    // 描述 + 流程（优先用 function-info，没有则用 check 的）
                    const rawDesc = func.description || checkDescMap.get(func.name) || '';
                    const { description, process } = this.parseDescriptionFull(rawDesc);
                    if (description) {
                        md.appendMarkdown(`> ${description}\n\n`);
                    }
                    if (process && process.length > 0) {
                        md.appendMarkdown(`**${t('bubble.process')}**\n\n`);
                        for (let i = 0; i < process.length; i++) {
                            md.appendMarkdown(`${i + 1}. ${process[i]}\n`);
                        }
                        md.appendMarkdown('\n');
                    }
                }

                return this.finalizeMd(md);
            }
        } catch (err) {
            log(`[ModuleTree] function-info API failed for ${item.relativePath}: ${err}`);
        }

        // ─── Fallback: 只有 check 数据 ───
        if (checkDescMap.size > 0) {
            md.appendMarkdown(`**${t('tree.funcList')}** (${checkDescMap.size})\n\n`);
            for (const [name, desc] of checkDescMap) {
                const { description } = this.parseDescriptionFull(desc);
                md.appendMarkdown(`- \`${name}\`${description ? ` — ${description}` : ''}\n`);
            }
        }

        return this.finalizeMd(md);
    }

    // ─── 工具方法 ───

    /** 创建可滚动的 MarkdownString（带 HTML 容器） */
    private createScrollableMd(): vscode.MarkdownString {
        const md = new vscode.MarkdownString();
        md.isTrusted = { enabledCommands: ['githave-ai.sendToChat', 'githave-ai.bubbleAnalyze'] };
        md.supportHtml = true;
        // 开启可滚动容器
        md.appendMarkdown(`<div style="max-height:500px;overflow-y:auto;padding-right:8px;">\n\n`);
        return md;
    }

    /** 关闭可滚动容器 */
    private finalizeMd(md: vscode.MarkdownString): vscode.MarkdownString {
        md.appendMarkdown(`\n\n</div>`);
        return md;
    }

    /** 简单解析：只返回 description 文本 */
    private parseDescription(raw: string): string {
        if (!raw) { return ''; }
        try {
            const parsed = JSON.parse(raw.trim());
            return parsed.description || raw;
        } catch {
            return raw;
        }
    }

    /** 完整解析：返回 description + process 流程步骤 */
    private parseDescriptionFull(raw: string): { description: string; process: string[] } {
        if (!raw) { return { description: '', process: [] }; }
        try {
            const parsed = JSON.parse(raw.trim());
            return {
                description: parsed.description || '',
                process: Array.isArray(parsed.process) ? parsed.process : [],
            };
        } catch {
            return { description: raw, process: [] };
        }
    }
}
