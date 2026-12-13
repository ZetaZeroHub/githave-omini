import * as vscode from 'vscode';
import * as path from 'path';
import { FMClient } from './core/fm-client';
import { LLMAdapter } from './core/llm-adapter';
import { ToolRegistry } from './core/tool-registry';
import { TodoManager, createTodoHandler } from './core/todo-manager';
import { createBuiltinHandlers } from './core/tool-handlers';
import { createTaskHandler } from './core/subagent';
import { SkillLoader, createBuiltinSkills, createLoadSkillHandler } from './core/skill-loader';
import { ContextCompactor, createCompactHandler } from './core/context-compactor';
import { TaskManager, createTaskManagerHandlers } from './core/task-manager';
import { BackgroundManager, createBackgroundHandlers } from './core/background-manager';
import { MessageBus, createMessageBusHandlers } from './core/message-bus';
import { TeammateManager, createTeammateHandlers } from './core/teammate-manager';
import { WorktreeManager, createWorktreeHandlers } from './core/worktree-manager';
import { ChatController } from './chat/chat-controller';
import { ChatViewProvider } from './chat/chat-provider';
import { BubbleProvider, registerBubbleCommands } from './bubble/bubble-provider';
import { IndexManager } from './index/index-manager';
import { StatusBar } from './views/status-bar';
import { ModuleTreeProvider } from './views/module-tree-provider';
import { registerProductCommands } from './views/product-commands';
import { useSecrets } from './utils/config';
import { initLogger, log } from './utils/logger';
import { COMMANDS, buildSystemPromptAct, buildSystemPromptPlan } from './utils/constants';
import { initLocale, setLocale, t } from './utils/i18n';

export function activate(context: vscode.ExtensionContext) {
    if (!vscode.workspace.isTrusted) { return; }
    useSecrets(context.secrets);
    // 初始化日志
    initLogger();
    log('GitHave AI 插件正在启动...');

    // 初始化 i18n
    initLocale();

    // ─── 核心服务实例化 ───
    const fmClient = new FMClient();
    const llmAdapter = new LLMAdapter();

    // ─── 工具注册表 (S02: Dispatch Map) ───
    const toolRegistry = new ToolRegistry();

    // 注册内置工具 (code_search, list_functions, etc.)
    const builtinHandlers = createBuiltinHandlers(fmClient);
    toolRegistry.registerTools(builtinHandlers);

    // ─── TodoManager (S03) ───
    const todoManager = new TodoManager();
    toolRegistry.registerTool(createTodoHandler(todoManager));

    // ─── SubAgent (S04: 子任务委派) ───
    toolRegistry.registerTool(createTaskHandler(llmAdapter, toolRegistry));

    // ─── SkillLoader (S05: 两层技能加载) ───
    const skillLoader = new SkillLoader();
    skillLoader.registerSkills(createBuiltinSkills());
    registerProductCommands(context, fmClient, skillLoader);
    toolRegistry.registerTool(createLoadSkillHandler(skillLoader));

    // ─── ContextCompactor (S06: 三层上下文压缩) ───
    const compactor = new ContextCompactor(llmAdapter);

    // ─── TaskManager (S07: 持久化任务图) ───
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const storageRoot = workspaceRoot || context.globalStorageUri.fsPath;
    const tasksDir = path.join(storageRoot, '.githave', 'tasks');
    const taskMgr = new TaskManager(tasksDir);
    toolRegistry.registerTools(createTaskManagerHandlers(taskMgr));

    // ─── BackgroundManager (S08: 后台任务) ───
    const bgManager = new BackgroundManager();
    toolRegistry.registerTools(createBackgroundHandlers(bgManager));

    // ─── MessageBus (S09: JSONL 邮箱) ───
    const inboxDir = path.join(storageRoot, '.githave', 'team', 'inbox');
    const messageBus = new MessageBus(inboxDir);
    toolRegistry.registerTools(createMessageBusHandlers(messageBus));

    // ─── TeammateManager (S09+S10+S11: 团队协作) ───
    const teamDir = path.join(storageRoot, '.githave', 'team');
    const teamManager = new TeammateManager(teamDir, messageBus, llmAdapter, toolRegistry, taskMgr);
    toolRegistry.registerTools(createTeammateHandlers(teamManager));

    // ─── WorktreeManager (S12: Worktree 隔离) ───
    const worktreeDir = path.join(storageRoot, '.githave', 'worktrees');
    const wtManager = new WorktreeManager(worktreeDir, taskMgr);
    toolRegistry.registerTools(createWorktreeHandlers(wtManager));

    // ─── 动态系统提示 (S05: 第一层注入) ───
    const skillDescriptions = skillLoader.getDescriptions();
    log(`[Skills] 技能描述已注入系统提示 (${skillLoader.size} 个技能)`);

    // ─── ChatController (S01: Agent Loop) ───
    const chatController = new ChatController(llmAdapter, toolRegistry, todoManager, compactor, bgManager, skillDescriptions);

    // 注册 compact 工具（需要 chatController 的 getMessages/setMessages）
    toolRegistry.registerTool(createCompactHandler(
        compactor,
        () => chatController.getMessages(),
        (msgs) => chatController.setMessages(msgs),
    ));

    const indexManager = new IndexManager(fmClient);
    const statusBar = new StatusBar(fmClient);

    // ─── Chat Webview ───
    const chatProvider = new ChatViewProvider(context.extensionUri, chatController, taskMgr, teamManager, wtManager, context.extension.packageJSON.version);
    chatProvider.setGlobalState(context.workspaceState);
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatProvider)
    );

    // ─── 气泡浮窗 (Hover Provider) ───
    const bubbleProvider = new BubbleProvider(fmClient, llmAdapter);
    context.subscriptions.push(
        vscode.languages.registerHoverProvider({ scheme: 'file' }, bubbleProvider)
    );

    // ─── Module Explorer (TreeView) ───
    const moduleTreeProvider = new ModuleTreeProvider(fmClient);
    const moduleTreeView = vscode.window.createTreeView('githave-ai.moduleExplorer', {
        treeDataProvider: moduleTreeProvider,
        showCollapseAll: true,
    });
    moduleTreeView.title = t('tree.viewTitleModuleExplorer');
    context.subscriptions.push(moduleTreeView);

    // ─── 注册命令 ───
    context.subscriptions.push(
        vscode.commands.registerCommand(COMMANDS.NEW_CHAT, () => {
            chatProvider.newChat();
        }),
        vscode.commands.registerCommand(COMMANDS.CLEAR_CHAT, () => {
            chatProvider.clearChat();
        }),
        vscode.commands.registerCommand(COMMANDS.TOGGLE_MODE, () => {
            chatProvider.toggleMode();
        }),
        vscode.commands.registerCommand(COMMANDS.BUILD_INDEX, () => {
            return vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: 'Githave AI',
                cancellable: false,
            }, async (progress) => {
                await indexManager.buildIndex(progress);
            });
        }),
        vscode.commands.registerCommand('githave-ai.refreshModuleTree', () => {
            moduleTreeProvider.refresh();
        }),
    );

    // ─── 注册气泡浮窗相关命令 ───
    registerBubbleCommands(context, fmClient, llmAdapter, (text) => {
        chatProvider.injectContext(text);
    });

    // ─── ModuleTree 右键菜单命令 ───
    context.subscriptions.push(
        vscode.commands.registerCommand('githave-ai.treeItemSendToChat', (item: import('./views/module-tree-provider').ModuleTreeItem) => {
            if (!item) { return; }
            const text = item.funcName
                ? t('bubble.analyzeCallChain', { name: item.funcName })
                : `Analyze module: ${item.relativePath}`;
            chatProvider.injectContext(text);
        }),
        vscode.commands.registerCommand('githave-ai.treeItemDeepAnalyze', (item: import('./views/module-tree-provider').ModuleTreeItem) => {
            if (!item) { return; }
            return vscode.commands.executeCommand('githave-ai.bubbleAnalyze', {
                function: item.funcName, file: item.relativePath
            });
        }),
    );

    // ─── 监听设置变更（语言切换） ───
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('githave-ai.fm.autoIndex')) { indexManager.startWatching(); }
            if (e.affectsConfiguration('githave-ai.language')) {
                const lang = vscode.workspace.getConfiguration('githave-ai').get<string>('language', 'zh');
                setLocale(lang === 'en' ? 'en' : 'zh');
                // 动态刷新视图标题
                moduleTreeView.title = t('tree.viewTitleModuleExplorer');
                chatProvider.updateViewTitle(t('tree.viewTitleChat'));
                moduleTreeProvider.refresh();
                log(`[i18n] 语言已切换为: ${lang}`);
            }
        })
    );

    // ─── 启动后台服务 ───
    statusBar.startHealthCheck();
    indexManager.startWatching();

    // ─── 清理 ───
    context.subscriptions.push({
        dispose: () => {
            statusBar.dispose();
            indexManager.dispose();
            teamManager.dispose();
        },
    });

    log(`Githave AI 插件已激活! ✅ (${toolRegistry.getToolNames().length} 工具: ${toolRegistry.getToolNames().join(', ')}), (${skillLoader.size} 技能)`);
}

export function deactivate() {
    log('GitHave AI 插件已停用');
}
