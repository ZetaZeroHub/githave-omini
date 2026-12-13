import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { ChatController, ChatMode } from './chat-controller';
import { TaskManager } from '../core/task-manager';
import { TeammateManager } from '../core/teammate-manager';
import { WorktreeManager } from '../core/worktree-manager';
import { log, logError } from '../utils/logger';

/**
 * ChatViewProvider — GitHave AI 主面板
 *
 * 多 Tab 布局:
 *   💬 Chat    — 对话面板 (含历史记录)
 *   📋 Tasks   — 任务看板 (S07)
 *   👥 Team    — 团队管理 (S09-S11)
 *   ⚙️ Settings — 配置面板
 */
export class ChatViewProvider implements vscode.WebviewViewProvider {

    public static readonly viewType = 'githave-ai.chatView';
    private webviewView?: vscode.WebviewView;
    private ready = false;
    private pendingContext: string[] = [];
    private sending = false;
    private conversation = 0;
    private chatController: ChatController;
    private taskManager: TaskManager;
    private teamManager: TeammateManager;
    private wtManager: WorktreeManager;
    private globalState: vscode.Memento | undefined;

    /** 聊天历史（渲染层），用于 webview 重建时恢复 */
    private chatVisualHistory: Array<{ role: string; text: string }> = [];

    constructor(
        private readonly extensionUri: vscode.Uri,
        chatController: ChatController,
        taskManager: TaskManager,
        teamManager: TeammateManager,
        wtManager: WorktreeManager,
        private readonly version: string,
    ) {
        this.chatController = chatController;
        this.taskManager = taskManager;
        this.teamManager = teamManager;
        this.wtManager = wtManager;
    }

    /** 注入 globalState 用于持久化聊天历史 */
    setGlobalState(state: vscode.Memento) {
        this.globalState = state;
        // 恢复历史
        const saved = state.get<Array<{ role: string; text: string }>>('githave.chatHistory', []);
        if (saved.length > 0) {
            this.chatVisualHistory = saved;
        }
    }

    private persistHistory() {
        if (this.globalState) {
            // 只保留最近 100 条
            const toSave = this.chatVisualHistory.slice(-100);
            this.globalState.update('githave.chatHistory', toSave);
        }
    }

    /** 动态更新 webview 视图标题（i18n） */
    updateViewTitle(title: string) {
        if (this.webviewView) {
            this.webviewView.title = title;
        }
    }

    resolveWebviewView(
        webviewView: vscode.WebviewView,
        _context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken,
    ) {
        this.webviewView = webviewView;
        this.ready = false;
        webviewView.onDidDispose(() => {
            if (this.webviewView === webviewView) {
                this.webviewView = undefined;
                this.ready = false;
            }
        });

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [this.extensionUri],
        };


        webviewView.webview.onDidReceiveMessage(async (message) => {
            if (!message || typeof message.type !== 'string' || webviewView !== this.webviewView) { return; }
            try {
                switch (message.type) {
                    case 'product':
                        if (['resources','skills','mcpTools','setApiKey','setFmToken'].includes(message.action)) {
                            await vscode.commands.executeCommand('githave-ai.' + message.action);
                        }
                        break;
                    case 'sendMessage':
                        if (this.sending || typeof message.text !== 'string' || !message.text.trim()) { break; }
                        this.sending = true;
                        try { await this.handleSendMessage(message.text); }
                        finally { this.sending = false; }
                        break;
                    case 'toggleMode':
                        this.handleToggleMode();
                        break;
                    case 'clearChat':
                        this.handleClearChat();
                        break;
                    case 'cancelStream':
                        this.chatController.cancelStream();
                        break;
                    case 'ready':
                        this.ready = true;
                        this.flushPendingContext();
                        if (this.sending) { this.postMessage({ type: 'startThinking' }); }
                        this.postMessage({ type: 'setMode', mode: this.chatController.getMode() });
                        // 恢复聊天历史到 webview
                        if (this.chatVisualHistory.length > 0) {
                            this.postMessage({ type: 'restoreHistory', messages: this.chatVisualHistory });
                        }
                        break;
                    // ─── Tasks ───
                    case 'fetchTasks':
                        this.refreshTasks();
                        break;
                    case 'createTask':
                        this.taskManager.create(message.subject, message.description || '');
                        this.refreshTasks();
                        break;
                    case 'updateTask':
                        this.taskManager.update(message.taskId, { status: message.status });
                        this.refreshTasks();
                        break;
                    // ─── Team ───
                    case 'fetchTeam':
                        this.refreshTeam();
                        break;
                    case 'spawnTeammate':
                        this.teamManager.spawn(message.name, message.role, message.prompt);
                        this.refreshTeam();
                        break;
                    case 'shutdownTeammate':
                        this.teamManager.requestShutdown(message.name);
                        this.refreshTeam();
                        break;
                    // ─── Settings ───
                    case 'getSettings':
                        this.sendCurrentSettings();
                        break;
                    case 'saveSettings':
                        await this.applySettings(message.settings);
                        break;
                }
            } catch (err) {
                logError('[WebviewMsg] 处理消息异常', err);
                this.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) });
            }
        });
        webviewView.webview.html = this.getHtmlContent(webviewView.webview);
    }

    private async handleSendMessage(text: string) {
        const conversation = this.conversation;
        // 记录用户消息到可视历史
        this.chatVisualHistory.push({ role: 'user', text });

        this.postMessage({ type: 'startThinking' });

        let fullAssistantText = '';

        try {
            await this.chatController.sendMessage(
                text,
                (chunk) => {
                    fullAssistantText += chunk;
                    this.postMessage({ type: 'streamChunk', text: chunk });
                },
                (toolName, status) => {
                    this.postMessage({ type: 'toolCall', name: toolName, status });
                },
                (_fullText) => {
                    // 记录 AI 回复到可视历史
                    if (fullAssistantText && conversation === this.conversation) {
                        this.chatVisualHistory.push({ role: 'assistant', text: fullAssistantText });
                    }
                    this.persistHistory();
                    this.postMessage({ type: 'streamEnd' });
                },
                (error) => {
                    logError('[ChatProvider] sendMessage onError 回调', error);
                    this.postMessage({ type: 'error', message: error });
                },
                (todoRendered) => {
                    this.postMessage({ type: 'todoUpdate', rendered: todoRendered });
                },
            );
        } catch (err) {
            logError('[ChatProvider] handleSendMessage 异常', err);
            this.postMessage({
                type: 'error',
                message: `发送失败: ${err instanceof Error ? err.message : String(err)}`,
            });
        }
    }

    private handleToggleMode() {
        const newMode = this.chatController.toggleMode();
        this.postMessage({ type: 'setMode', mode: newMode });
    }

    private handleClearChat() {
        this.conversation++;
        this.chatController.cancelStream();
        this.chatController.clearHistory();
        this.chatVisualHistory = [];
        this.persistHistory();
        this.postMessage({ type: 'chatCleared' });
    }

    private refreshTasks() {
        const list = this.taskManager.listAll();
        this.postMessage({ type: 'tasksData', data: list });
    }

    private refreshTeam() {
        const list = this.teamManager.listTeam();
        this.postMessage({ type: 'teamData', data: list });
    }

    private sendCurrentSettings() {
        const config = vscode.workspace.getConfiguration('githave-ai');
        this.postMessage({
            type: 'settingsData',
            settings: {
                provider: config.get('llm.provider', 'dashscope'),
                apiEndpoint: config.get('llm.apiEndpoint', ''),
                model: config.get('llm.model', 'qwen-plus'),
                maxTokens: config.get('llm.maxTokens', 4096),
                defaultMode: config.get('chat.defaultMode', 'act'),
            },
        });
    }

    private async applySettings(s: Record<string, unknown>) {
        let endpoint: URL;
        try { endpoint = new URL(String(s.apiEndpoint)); }
        catch { throw new Error('请填写正确的模型服务地址。'); }
        if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
            endpoint.search || endpoint.hash || !['dashscope','openai','ollama','custom'].includes(String(s.provider)) ||
            !['plan','act'].includes(String(s.defaultMode)) || typeof s.model !== 'string' || !s.model.trim() ||
            !Number.isSafeInteger(Number(s.maxTokens)) || Number(s.maxTokens) < 1) {
            throw new Error('请检查地址、模型与最大 Token 数。请使用专用命令配置密钥。');
        }
        const config = vscode.workspace.getConfiguration('githave-ai');
        if (s.provider !== undefined) { await config.update('llm.provider', s.provider, vscode.ConfigurationTarget.Global); }
        if (s.apiEndpoint !== undefined) { await config.update('llm.apiEndpoint', s.apiEndpoint, vscode.ConfigurationTarget.Global); }
        if (s.model !== undefined) { await config.update('llm.model', s.model, vscode.ConfigurationTarget.Global); }
        if (s.maxTokens !== undefined) { await config.update('llm.maxTokens', Number(s.maxTokens), vscode.ConfigurationTarget.Global); }
        if (s.defaultMode !== undefined) { await config.update('chat.defaultMode', s.defaultMode, vscode.ConfigurationTarget.Global); }
        this.chatController.setMode(s.defaultMode === 'plan' ? 'plan' : 'act');
        this.postMessage({ type: 'setMode', mode: this.chatController.getMode() });
        this.postMessage({ type: 'settingsSaved' });
        log('[Settings] 配置已保存');
    }

    public newChat() { this.handleClearChat(); }
    public clearChat() { this.handleClearChat(); }
    public toggleMode() { this.handleToggleMode(); }

    public injectContext(text: string) {
        if (!text || typeof text !== 'string') { return; }
        this.pendingContext.push(text);
        this.flushPendingContext();
        void vscode.commands.executeCommand('githave-ai.chatView.focus');
    }

    private flushPendingContext() {
        if (this.ready && this.webviewView && this.pendingContext.length) {
            this.postMessage({ type: 'injectContext', text: this.pendingContext.join('\n\n') });
            this.pendingContext = [];
        }
    }

    private postMessage(message: unknown) {
        this.webviewView?.webview.postMessage(message);
    }

    // ═══════════════════════════════════════════════════
    //  HTML — 全量内联 Webview (无 inline onclick)
    // ═══════════════════════════════════════════════════
    private getHtmlContent(webview: vscode.Webview): string {
        const nonce = randomBytes(18).toString('base64');

        // Logo URI
        const logoUri = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, 'media', 'logo.png')
        );

        return /*html*/`<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
    <title>GitHave AI</title>
    <style>
:root {
    --bg: var(--vscode-editor-background);
    --fg: var(--vscode-editor-foreground);
    --fg-dim: var(--vscode-descriptionForeground, rgba(128,128,128,0.9));
    --input-bg: var(--vscode-input-background);
    --input-fg: var(--vscode-input-foreground);
    --input-border: var(--vscode-input-border, rgba(128,128,128,0.4));
    --btn-bg: var(--vscode-button-background);
    --btn-fg: var(--vscode-button-foreground);
    --btn-hover: var(--vscode-button-hoverBackground);
    --badge-bg: var(--vscode-badge-background);
    --badge-fg: var(--vscode-badge-foreground);
    --border: var(--vscode-panel-border, rgba(128,128,128,0.2));
    --hover-bg: var(--vscode-list-hoverBackground, rgba(128,128,128,0.1));
    --active-bg: var(--vscode-list-activeSelectionBackground, rgba(100,100,255,0.15));
    --success: #4caf50;
    --info: var(--vscode-textLink-foreground, #3794ff);
}
* { margin: 0; padding: 0; box-sizing: border-box; }
body {
    font-family: var(--vscode-font-family, -apple-system, sans-serif);
    font-size: 12px; color: var(--fg); background: var(--bg);
    display: flex; flex-direction: column; height: 100vh; overflow: hidden;
}
/* Header */
.header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 6px 10px; border-bottom: 1px solid var(--border); flex-shrink: 0;
}
.header-left { display: flex; align-items: center; gap: 6px; font-weight: 600; font-size: 12px; }
.header-left img.hdr-logo {
    width: 20px; height: 20px; border-radius: 3px;
    filter: drop-shadow(0 0 3px rgba(55, 148, 255, 0.4));
    transition: filter 0.3s;
}
.header-left img.hdr-logo:hover {
    filter: drop-shadow(0 0 6px rgba(55, 148, 255, 0.7));
}
.header-right { display: flex; align-items: center; gap: 4px; }
.hdr-btn {
    background: none; border: none; color: var(--fg-dim); cursor: pointer;
    padding: 3px 5px; border-radius: 3px; font-size: 12px; transition: background 0.15s;
}
.hdr-btn:hover { background: var(--hover-bg); color: var(--fg); }
.mode-pill {
    font-size: 10px; padding: 1px 7px; border-radius: 2px;
    background: var(--badge-bg); color: var(--badge-fg);
    cursor: pointer; user-select: none; letter-spacing: 0.3px; text-transform: uppercase;
}
/* Tabs */
.tabs { display: flex; border-bottom: 1px solid var(--border); flex-shrink: 0; }
.tab {
    border: 0; background: transparent; font-family: inherit;
    flex: 1; padding: 5px 0; text-align: center; cursor: pointer; font-size: 11px;
    color: var(--fg-dim); border-bottom: 2px solid transparent;
    transition: all 0.15s; user-select: none;
}
.tab:hover { color: var(--fg); background: var(--hover-bg); }
.tab.active { color: var(--info); border-bottom-color: var(--info); }
/* Panels */
.panel { display: none; flex: 1; flex-direction: column; overflow: hidden; }
.panel.active { display: flex; }
/* Chat */
.messages {
    flex: 1; overflow-y: auto; padding: 8px 10px;
    display: flex; flex-direction: column; gap: 8px;
}
.messages::-webkit-scrollbar { width: 4px; }
.messages::-webkit-scrollbar-thumb { background: rgba(128,128,128,0.25); border-radius: 2px; }
.msg {
    max-width: 96%; padding: 7px 10px; line-height: 1.55; word-break: break-word;
    animation: fi 0.15s ease; font-size: 12px; border-radius: 2px;
}
@keyframes fi { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; } }
.msg.user { align-self: flex-end; background: var(--active-bg); }
.msg.assistant { align-self: flex-start; border-left: 2px solid var(--info); padding-left: 10px; }
.msg pre {
    background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.1));
    padding: 6px 8px; border-radius: 2px; overflow-x: auto; margin: 4px 0;
    font-family: var(--vscode-editor-font-family, monospace); font-size: 11px;
}
.msg code {
    font-family: var(--vscode-editor-font-family, monospace); font-size: 11px;
    background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.1));
    padding: 1px 3px; border-radius: 1px;
}
.msg pre code { background: none; padding: 0; }
.tool-ind {
    display: flex; align-items: center; gap: 5px; padding: 4px 8px;
    background: var(--hover-bg); font-size: 11px; color: var(--fg-dim); border-radius: 2px;
}
.spinner {
    width: 10px; height: 10px; border: 1.5px solid rgba(128,128,128,0.2);
    border-top-color: var(--info); border-radius: 50%; animation: sp 0.5s linear infinite;
}
@keyframes sp { to { transform: rotate(360deg); } }
.thinking {
    display: flex; align-items: center; gap: 6px; padding: 6px 10px;
    opacity: 0.5; font-style: italic; font-size: 11px;
}
.thinking .dots span {
    display: inline-block; width: 4px; height: 4px; background: var(--fg);
    border-radius: 50%; margin: 0 1px; animation: bn 1.4s infinite ease-in-out both;
}
.thinking .dots span:nth-child(1) { animation-delay: -0.32s; }
.thinking .dots span:nth-child(2) { animation-delay: -0.16s; }
@keyframes bn { 0%,80%,100% { transform: scale(0); } 40% { transform: scale(1); } }
.welcome {
    flex: 1; display: flex; flex-direction: column; align-items: center;
    justify-content: center; text-align: center; padding: 16px; opacity: 0.7;
}
.welcome img.welcome-logo {
    width: 64px; height: 64px; margin-bottom: 12px; border-radius: 8px;
    filter: drop-shadow(0 2px 8px rgba(55, 148, 255, 0.25));
    animation: logoFloat 3s ease-in-out infinite;
}
@keyframes logoFloat {
    0%, 100% { transform: translateY(0); }
    50% { transform: translateY(-4px); }
}
.product-actions { display: flex; flex-wrap: wrap; gap: 6px; justify-content: center; margin: 12px 0; }
.product-actions button { border: 1px solid var(--border); border-radius: 4px; padding: 5px 8px; background: transparent; color: var(--info); cursor: pointer; }
.product-actions button:hover { background: var(--hover-bg); }
.welcome h3 { margin-bottom: 6px; font-size: 13px; font-weight: 600; }
.welcome p { font-size: 11px; max-width: 260px; line-height: 1.5; }
.welcome .brand { font-size: 10px; margin-top: 8px; color: var(--fg-dim); letter-spacing: 0.5px; }
.todo-bar {
    padding: 5px 8px; background: var(--hover-bg); font-size: 11px;
    font-family: var(--vscode-editor-font-family, monospace);
    white-space: pre-wrap; line-height: 1.5; border-bottom: 1px solid var(--border);
}
/* Input */
.input-area { border-top: 1px solid var(--border); padding: 8px 10px; flex-shrink: 0; }
.input-row { display: flex; gap: 5px; align-items: flex-end; }
.input-row textarea {
    flex: 1; resize: none; background: var(--input-bg); color: var(--input-fg);
    border: 1px solid var(--input-border); border-radius: 2px; padding: 6px 8px;
    font-family: var(--vscode-font-family); font-size: 12px; outline: none;
    min-height: 30px; max-height: 100px; line-height: 1.4; transition: border-color 0.15s;
}
.input-row textarea:focus { border-color: var(--info); }
.send-btn {
    width: 30px; height: 30px; border: none; background: var(--btn-bg); color: var(--btn-fg);
    border-radius: 2px; cursor: pointer; display: flex; align-items: center;
    justify-content: center; flex-shrink: 0; transition: background 0.15s;
}
.send-btn:hover { background: var(--btn-hover); }
.send-btn:disabled { opacity: 0.3; cursor: default; }
.send-btn svg { width: 14px; height: 14px; fill: currentColor; }
.input-foot {
    display: flex; justify-content: space-between; margin-top: 3px;
    font-size: 10px; color: var(--fg-dim);
}
/* List */
.list-panel { flex: 1; overflow-y: auto; padding: 8px 10px; }
.list-panel::-webkit-scrollbar { width: 4px; }
.list-panel::-webkit-scrollbar-thumb { background: rgba(128,128,128,0.25); border-radius: 2px; }
.list-header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 4px 0 6px; margin-bottom: 4px; border-bottom: 1px solid var(--border);
    font-size: 11px; font-weight: 600;
}
.list-empty { text-align: center; padding: 24px 0; color: var(--fg-dim); font-size: 11px; }
.list-item {
    padding: 5px 6px; font-size: 11px; border-bottom: 1px solid var(--border);
    display: flex; align-items: center; gap: 6px; cursor: default; transition: background 0.1s;
}
.list-item:hover { background: var(--hover-bg); }
.sm-btn {
    background: var(--btn-bg); color: var(--btn-fg); border: none;
    font-size: 10px; padding: 2px 6px; border-radius: 2px; cursor: pointer; white-space: nowrap;
}
.sm-btn:hover { background: var(--btn-hover); }
/* Form */
.form-row { display: flex; flex-direction: column; gap: 3px; margin-bottom: 8px; }
.form-row label { font-size: 11px; font-weight: 600; color: var(--fg-dim); }
.form-row input, .form-row select {
    background: var(--input-bg); color: var(--input-fg); border: 1px solid var(--input-border);
    border-radius: 2px; padding: 4px 6px; font-size: 12px; outline: none;
    font-family: var(--vscode-font-family);
}
.form-row input:focus, .form-row select:focus { border-color: var(--info); }
.inline-form { padding: 8px 10px; border-top: 1px solid var(--border); flex-shrink: 0; }
.inline-form-title { font-size: 11px; font-weight: 600; margin-bottom: 6px; }
.inline-inputs { display: flex; gap: 4px; }
.inline-inputs input {
    flex: 1; background: var(--input-bg); color: var(--input-fg);
    border: 1px solid var(--input-border); border-radius: 2px;
    padding: 4px 6px; font-size: 11px; outline: none;
}
.inline-inputs input:focus { border-color: var(--info); }
.toast {
    position: fixed; bottom: 60px; left: 50%; transform: translateX(-50%);
    background: var(--badge-bg); color: var(--badge-fg);
    padding: 4px 12px; border-radius: 2px; font-size: 11px;
    opacity: 0; transition: opacity 0.2s; pointer-events: none; z-index: 10;
}
.toast.show { opacity: 1; }
.settings-panel { flex: 1; overflow-y: auto; padding: 10px; }
    </style>
</head>
<body>
    <div class="header">
        <div class="header-left">
            <img class="hdr-logo" src="${logoUri}" alt="Githave" />
            GitHave AI
            <button type="button" class="mode-pill" id="modePill" title="切换计划与执行模式">ACT</button>
        </div>
        <div class="header-right">
            <button class="hdr-btn" data-product="resources" title="GitHave 门户与版本">v${this.version}</button>
            <button class="hdr-btn" id="btnClear" title="清空对话">✕</button>
        </div>
    </div>

    <div class="tabs" id="tabsBar">
        <button class="tab active" data-tab="chat">聊天</button>
        <button class="tab" data-tab="tasks">任务</button>
        <button class="tab" data-tab="team">团队</button>
        <button class="tab" data-tab="settings">设置</button>
    </div>

    <!-- Chat -->
    <div class="panel active" id="panel-chat">
        <div id="todoBar" class="todo-bar" style="display:none;"></div>
        <div class="messages" id="messages">
            <div class="welcome" id="welcome">
                <img class="welcome-logo" src="${logoUri}" alt="GitHave AI" />
                <h3>从当前代码开始</h3>
                <p>选中代码并发送到聊天，或在模块树中查看函数和调用关系。</p>
                <div class="product-actions">
                    <button data-product="skills">内置 Skill</button>
                    <button data-product="mcpTools">MCP 工具</button>
                    <button data-product="resources">FlashMemory 与下载</button>
                </div>
                <div class="brand">GitHave AI · v${this.version}</div>
            </div>
        </div>
        <div class="input-area">
            <div class="input-row">
                <textarea id="chatInput" placeholder="输入你的问题..." rows="1"></textarea>
                <button class="send-btn" id="sendBtn" aria-label="发送消息">
                    <svg viewBox="0 0 24 24"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>
                </button>
            </div>
            <div class="input-foot">
                <span id="statusText" role="status">就绪</span><button hidden class="hdr-btn" id="btnStop">停止</button>
                <span>Shift+Enter 换行 · Enter 发送</span>
            </div>
        </div>
    </div>

    <!-- Tasks -->
    <div class="panel" id="panel-tasks">
        <div class="list-panel" id="tasksList">
            <div class="list-header">
                <span>任务列表</span>
                <button class="sm-btn" id="btnRefreshTasks">刷新</button>
            </div>
            <div class="list-empty" id="tasksEmpty">暂无任务</div>
            <div id="tasksContent"></div>
        </div>
        <div class="inline-form">
            <div class="inline-form-title">快速创建任务</div>
            <div class="inline-inputs">
                <input id="newTaskInput" placeholder="任务标题" />
                <button class="sm-btn" id="btnCreateTask">创建</button>
            </div>
        </div>
    </div>

    <!-- Team -->
    <div class="panel" id="panel-team">
        <div class="list-panel" id="teamList">
            <div class="list-header">
                <span>团队成员</span>
                <button class="sm-btn" id="btnRefreshTeam">刷新</button>
            </div>
            <div class="list-empty" id="teamEmpty">暂无团队成员</div>
            <div id="teamContent"></div>
        </div>
        <div class="inline-form">
            <div class="inline-form-title">创建队友</div>
            <div class="inline-inputs">
                <input id="tmName" placeholder="名称" style="max-width:70px;" />
                <input id="tmRole" placeholder="角色" style="max-width:70px;" />
                <input id="tmPrompt" placeholder="初始任务" />
                <button class="sm-btn" id="btnSpawnTeammate">创建</button>
            </div>
        </div>
    </div>

    <!-- Settings -->
    <div class="panel" id="panel-settings">
        <div class="settings-panel">
            <div class="list-header"><span>⚙️ LLM 配置</span></div>
            <div class="form-row"><label>服务商</label>
                <select id="sProvider">
                    <option value="dashscope">DashScope (通义)</option>
                    <option value="openai">OpenAI</option>
                    <option value="ollama">Ollama (本地)</option>
                    <option value="custom">自定义</option>
                </select>
            </div>
            <div class="form-row"><label>接口地址</label><input id="sEndpoint" placeholder="https://..." /></div>
            <div class="product-actions"><button data-product="setApiKey">设置模型密钥</button><button data-product="setFmToken">设置索引令牌</button></div>
            <div class="form-row"><label>模型</label><input id="sModel" placeholder="qwen-plus" /></div>
            <div class="form-row"><label>最大 Token</label><input id="sMaxTokens" type="number" placeholder="4096" /></div>
            <div class="form-row"><label>默认模式</label>
                <select id="sMode">
                    <option value="act">Act (直接执行)</option>
                    <option value="plan">Plan (先计划)</option>
                </select>
            </div>
            <button class="sm-btn" id="btnSaveSettings" style="margin-top:6px;">保存配置</button>
            <p style="margin-top:8px;font-size:10px;color:var(--fg-dim);">先保存服务地址，再设置密钥。密钥保存在 VS Code 密钥存储中。</p>
        </div>
    </div>

    <div class="toast" id="toast"></div>

    <script nonce="${nonce}">
    (function(){
        const vscode = acquireVsCodeApi();
        const messagesEl = document.getElementById('messages');
        const chatInput = document.getElementById('chatInput');
        const sendBtn = document.getElementById('sendBtn');
        const modePill = document.getElementById('modePill');
        const stopBtn = document.getElementById('btnStop');
        stopBtn.addEventListener('click', function(){ vscode.postMessage({ type: 'cancelStream' }); });
        document.querySelectorAll('[data-product]').forEach(function(button) {
            button.addEventListener('click', function(){ vscode.postMessage({ type:'product', action: button.dataset.product }); });
        });
        const welcomeEl = document.getElementById('welcome');
        const statusText = document.getElementById('statusText');
        const todoBar = document.getElementById('todoBar');

        let isStreaming = false, curEl = null, curText = '';

        /* ═══ Tab 切换 (addEventListener, 不用 onclick) ═══ */
        document.getElementById('tabsBar').addEventListener('click', function(e) {
            const tab = e.target.closest('.tab');
            if (!tab) return;
            const name = tab.dataset.tab;
            document.querySelectorAll('.tab').forEach(function(t){ t.classList.toggle('active', t.dataset.tab === name); });
            document.querySelectorAll('.panel').forEach(function(p){ p.classList.toggle('active', p.id === 'panel-' + name); });
            if (name === 'tasks') vscode.postMessage({ type: 'fetchTasks' });
            if (name === 'team') vscode.postMessage({ type: 'fetchTeam' });
            if (name === 'settings') vscode.postMessage({ type: 'getSettings' });
        });

        /* ═══ Header 按钮 ═══ */
        modePill.addEventListener('click', function(){ vscode.postMessage({ type: 'toggleMode' }); });
        document.getElementById('btnClear').addEventListener('click', function(){ vscode.postMessage({ type: 'clearChat' }); });

        /* ═══ Chat 输入 ═══ */
        chatInput.addEventListener('keydown', function(e) {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMsg(); }
        });
        chatInput.addEventListener('input', function() {
            chatInput.style.height = 'auto';
            chatInput.style.height = Math.min(chatInput.scrollHeight, 100) + 'px';
        });
        sendBtn.addEventListener('click', sendMsg);

        function sendMsg() {
            var text = chatInput.value.trim();
            if (!text || isStreaming) return;
            if (welcomeEl) welcomeEl.style.display = 'none';
            isStreaming = true; sendBtn.disabled = true;
            addMsg('user', text);
            chatInput.value = ''; chatInput.style.height = 'auto';
            vscode.postMessage({ type: 'sendMessage', text: text });
        }

        /* ═══ Tasks 按钮 ═══ */
        document.getElementById('btnRefreshTasks').addEventListener('click', function(){
            vscode.postMessage({ type: 'fetchTasks' });
        });
        document.getElementById('btnCreateTask').addEventListener('click', function(){
            var v = document.getElementById('newTaskInput').value.trim();
            if (!v) return;
            vscode.postMessage({ type: 'createTask', subject: v });
            document.getElementById('newTaskInput').value = '';
            toast('任务已创建');
        });

        /* ═══ Team 按钮 ═══ */
        document.getElementById('btnRefreshTeam').addEventListener('click', function(){
            vscode.postMessage({ type: 'fetchTeam' });
        });
        document.getElementById('btnSpawnTeammate').addEventListener('click', function(){
            var n = document.getElementById('tmName').value.trim();
            var r = document.getElementById('tmRole').value.trim();
            var p = document.getElementById('tmPrompt').value.trim();
            if (!n || !r || !p) return;
            vscode.postMessage({ type: 'spawnTeammate', name: n, role: r, prompt: p });
            document.getElementById('tmName').value = '';
            document.getElementById('tmRole').value = '';
            document.getElementById('tmPrompt').value = '';
            toast('队友已创建');
        });

        /* ═══ Settings 按钮 ═══ */
        document.getElementById('btnSaveSettings').addEventListener('click', function(){
            vscode.postMessage({
                type: 'saveSettings',
                settings: {
                    provider: document.getElementById('sProvider').value,
                    apiEndpoint: document.getElementById('sEndpoint').value,
                    model: document.getElementById('sModel').value,
                    maxTokens: document.getElementById('sMaxTokens').value,
                    defaultMode: document.getElementById('sMode').value,
                }
            });
        });

        /* ═══ 消息渲染 ═══ */
        function addMsg(role, text) {
            var el = document.createElement('div');
            el.className = 'msg ' + role;
            el.innerHTML = md(text);
            messagesEl.appendChild(el);
            scrollBot();
            return el;
        }
        function scrollBot(){ messagesEl.scrollTop = messagesEl.scrollHeight; }
        function showThinking(){
            var el = document.createElement('div');
            el.className = 'thinking'; el.id = 'thinkInd';
            el.innerHTML = '思考中 <div class="dots"><span></span><span></span><span></span></div>';
            messagesEl.appendChild(el); scrollBot();
        }
        function hideThinking(){ var el = document.getElementById('thinkInd'); if(el) el.remove(); }
        function addToolInd(name, status){
            hideThinking();
            name = esc(name);
            var id = 'tool-' + name.replace(/[^a-zA-Z0-9]/g, '');
            var el = document.getElementById(id);
            if(!el){ el = document.createElement('div'); el.className = 'tool-ind'; el.id = id; messagesEl.appendChild(el); }
            el.innerHTML = status === 'calling'
                ? '<div class="spinner"></div> ' + name + '...'
                : '<span style="color:var(--success)">✓</span> ' + name;
            scrollBot();
        }

        /* Markdown */
        function md(text){
            var h = esc(text);
            h = h.replace(/\`\`\`(\\w*)\\n([\\s\\S]*?)\`\`\`/g, '<pre><code>$2</code></pre>');
            h = h.replace(/\`([^\`]+)\`/g, '<code>$1</code>');
            h = h.replace(/\\*\\*(.+?)\\*\\*/g, '<strong>$1</strong>');
            h = h.replace(/^### (.+)$/gm, '<h4>$1</h4>');
            h = h.replace(/^## (.+)$/gm, '<h3>$1</h3>');
            h = h.replace(/^# (.+)$/gm, '<h2>$1</h2>');
            h = h.replace(/^- (.+)$/gm, '• $1<br>');
            h = h.replace(/\\n/g, '<br>');
            return h;
        }
        function esc(t){ var d = document.createElement('div'); d.textContent = t; return d.innerHTML; }

        function toast(msg){
            var el = document.getElementById('toast');
            el.textContent = msg; el.classList.add('show');
            setTimeout(function(){ el.classList.remove('show'); }, 1500);
        }

        function renderTasks(data){
            var cont = document.getElementById('tasksContent');
            var empty = document.getElementById('tasksEmpty');
            if(!data || data === '(暂无任务)'){ cont.innerHTML = ''; empty.style.display = 'block'; return; }
            empty.style.display = 'none';
            var lines = data.split('\\n').filter(function(l){ return l.trim(); });
            cont.innerHTML = lines.map(function(l){ return '<div class="list-item">' + esc(l) + '</div>'; }).join('');
        }
        function renderTeam(data){
            var cont = document.getElementById('teamContent');
            var empty = document.getElementById('teamEmpty');
            if(!data || data === '(暂无团队成员)'){ cont.innerHTML = ''; empty.style.display = 'block'; return; }
            empty.style.display = 'none';
            var lines = data.split('\\n').filter(function(l){ return l.trim(); });
            cont.innerHTML = lines.map(function(l){ return '<div class="list-item">' + esc(l) + '</div>'; }).join('');
        }
        function fillSettings(s){
            if(s.provider) document.getElementById('sProvider').value = s.provider;
            if(s.apiEndpoint) document.getElementById('sEndpoint').value = s.apiEndpoint;
            if(s.model) document.getElementById('sModel').value = s.model;
            if(s.maxTokens) document.getElementById('sMaxTokens').value = s.maxTokens;
            if(s.defaultMode) document.getElementById('sMode').value = s.defaultMode;
        }

        /* ═══ 接收消息 ═══ */
        window.addEventListener('message', function(event){
            var m = event.data;
            switch(m.type){
                case 'startThinking':
                    isStreaming = true; sendBtn.disabled = true; stopBtn.hidden = false;
                    statusText.textContent = '思考中...'; showThinking(); break;
                case 'streamChunk':
                    hideThinking();
                    if(!curEl){
                        curEl = document.createElement('div');
                        curEl.className = 'msg assistant';
                        messagesEl.appendChild(curEl);
                        curText = '';
                    }
                    curText += m.text;
                    curEl.innerHTML = md(curText);
                    scrollBot(); break;
                case 'toolCall':
                    addToolInd(m.name, m.status);
                    statusText.textContent = '🔧 ' + m.name; break;
                case 'streamEnd':
                    isStreaming = false; sendBtn.disabled = false; stopBtn.hidden = true;
                    curEl = null; curText = '';
                    statusText.textContent = '就绪'; hideThinking(); break;
                case 'error':
                    hideThinking(); isStreaming = false; sendBtn.disabled = false; stopBtn.hidden = true;
                    curEl = null; curText = '';
                    statusText.textContent = '就绪';
                    addMsg('assistant', '❌ ' + m.message); break;
                case 'setMode':
                    modePill.textContent = m.mode === 'act' ? 'ACT' : 'PLAN'; break;
                case 'todoUpdate':
                    todoBar.style.display = 'block';
                    todoBar.innerHTML = '📋 ' + esc(m.rendered).replace(/\\n/g, '<br>'); break;
                case 'chatCleared':
                    messagesEl.innerHTML = '';
                    todoBar.style.display = 'none';
                    if(welcomeEl){ messagesEl.appendChild(welcomeEl); welcomeEl.style.display = ''; }
                    curEl = null; curText = ''; break;
                case 'injectContext':
                    /* 切到 Chat tab */
                    document.querySelectorAll('.tab').forEach(function(t){ t.classList.toggle('active', t.dataset.tab === 'chat'); });
                    document.querySelectorAll('.panel').forEach(function(p){ p.classList.toggle('active', p.id === 'panel-chat'); });
                    chatInput.value += (chatInput.value ? '\\n\\n' : '') + m.text;
                    chatInput.style.height = 'auto';
                    chatInput.style.height = Math.min(chatInput.scrollHeight, 100) + 'px';
                    chatInput.focus(); break;
                case 'tasksData': renderTasks(m.data); break;
                case 'teamData': renderTeam(m.data); break;
                case 'settingsData': fillSettings(m.settings); break;
                case 'settingsSaved': toast('✓ 配置已保存'); break;
                case 'restoreHistory':
                    /* 恢复聊天历史 */
                    if(welcomeEl) welcomeEl.style.display = 'none';
                    (m.messages || []).forEach(function(item){
                        addMsg(item.role, item.text);
                    });
                    break;
            }
        });

        vscode.postMessage({ type: 'ready' });
    })();
    </script>
</body>
</html>`;
    }
}
