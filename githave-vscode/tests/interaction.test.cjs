const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { Script } = require('node:vm');
const Module = require('node:module');

const out = process.env.GITHAVE_TEST_OUT || path.join(__dirname, '..', 'out');
const manifest = require(path.join(out, '..', 'package.json'));
const prefs = {};
const commands = new Map();
const captured = [];
const vscode = {
    workspace: {
        isTrusted: true, workspaceFolders: [{ uri: { fsPath: '/fixture' } }],
        getConfiguration: section => ({
            get: (name, fallback) => prefs[section + '.' + name] ?? fallback,
            inspect: () => ({}),
        }),
        openTextDocument: async options => options
    },
    window: {
        showWarningMessage: async () => undefined,
        showInformationMessage: async () => undefined,
        showTextDocument: async doc => captured.push(doc),
        showQuickPick: async rows => rows[0],
        showInputBox: async () => 'test-only-value',
        withProgress: async (_, run) => run({}, { isCancellationRequested: false }),
        createWebviewPanel: () => ({ webview: {} })
    },
    commands: {
        registerCommand: (id, handler) => commands.set(id, handler),
        executeCommand: async id => captured.push(id)
    },
    Uri: { joinPath: (...parts) => parts.join('/'), parse: raw => raw },
    ViewColumn: { Beside: 2 },
    ProgressLocation: { Notification: 15 }
};

const originalLoad = Module._load;
Module._load = function (name, ...args) {
    return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
};
const from = name => require(path.join(out, name));
const { ChatViewProvider } = from('chat/chat-provider');
const { ToolRegistry } = from('core/tool-registry');
const { SkillLoader, createBuiltinSkills } = from('core/skill-loader');
const { registerProductCommands } = from('views/product-commands');
const { registerBubbleCommands } = from('bubble/bubble-provider');
const { FMClient } = from('core/fm-client');
const { LLMAdapter } = from('core/llm-adapter');
const { useSecrets, editCredential, readCredential } = from('utils/config');
const { ChatController } = from('chat/chat-controller');
Module._load = originalLoad;
const context = { extension: { packageJSON: manifest, id: manifest.name }, subscriptions: [] };

test('manifest 和实际 Skill 命令一致，MCP 清单只读展示', async () => {
    const skills = new SkillLoader();
    skills.registerSkills(createBuiltinSkills());
    assert.equal(skills.size, 4);
    const fm = { mcpTools: async () => [{ name: 'fm.intent.route', description: '查询' }] };
    registerProductCommands(context, fm, skills);
    for (const id of commands.keys()) {
        assert.ok(manifest.contributes.commands.some(c => c.command === id));
    }
    await commands.get('githave-ai.skills')();
    assert.match(captured.at(-1).content, /code-review/);
    await commands.get('githave-ai.mcpTools')();
    assert.equal(captured.at(-1).language, 'plaintext');
    assert.match(captured.at(-1).content, /fm.intent.route/);
    assert.equal(manifest.contributes.configuration.properties['githave-ai.llm.apiKey'].default, '');
});

test('首次打开聊天时选中代码排队至 ready，脚本可解析且设置消息没有明文密钥', async () => {
    let receive;
    const messages = [];
    const provider = new ChatViewProvider('fixture', { getMode: () => 'act' }, {}, {}, {}, manifest.version);
    provider.injectContext('selected()');
    const webview = {
        cspSource: 'fixture', asWebviewUri: path => path,
        postMessage: msg => messages.push(msg),
        onDidReceiveMessage: handler => { receive = handler; }
    };
    provider.resolveWebviewView({ webview, onDidDispose() {} });
    const script = webview.html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
    assert.doesNotThrow(() => new Script(script));
    assert.ok(webview.html.includes('v' + manifest.version));
    assert.match(script, /e\.isComposing/);
    assert.equal(messages.length, 0);
    await receive({ type: 'ready' });
    await receive({ type: 'ready' });
    assert.deepEqual(messages.filter(m => m.type === 'injectContext'), [{ type: 'injectContext', text: 'selected()' }]);
    await receive({ type: 'getSettings' });
    assert.ok(!('apiKey' in messages.at(-1).settings));
    const previous = captured.length;
    await receive({ type: 'product', action: 'unknown' });
    assert.equal(captured.length, previous);
});

test('模型密钥按服务地址隔离，不传递给其他地址或 FlashMemory', async () => {
    const storage = new Map();
    useSecrets({ get: name => storage.get(name), store: (name, value) => storage.set(name, value) });
    await editCredential('llm');
    assert.equal(await readCredential('llm'), 'test-only-value');
    assert.equal(await readCredential('fm'), '');
    prefs['githave-ai.llm.apiEndpoint'] = 'https://example.invalid/v1';
    assert.equal(await readCredential('llm'), '');
    delete prefs['githave-ai.llm.apiEndpoint'];
});

test('FlashMemory 按真实响应解析工具，鉴权失败和无效响应不冒充成功', async (t) => {
    const network = t.mock.method(global, 'fetch', async (url, options) => {
        assert.match(url, /\/api\/tools\/mcp$/);
        assert.equal(options.redirect, 'error');
        assert.equal(options.method, 'GET');
        assert.equal(options.headers.Authorization, undefined);
        return Response.json({ code: 0, data: { tools: [{ function: { name: 'fm.health.check' } }, {}] } });
    });
    const fm = new FMClient();
    assert.deepEqual(await fm.mcpTools(), [{ name: 'fm.health.check', description: '' }]);
    network.mock.mockImplementation(async () => new Response('private', { status: 401 }));
    await assert.rejects(fm.health(), /身份验证失败/);
    network.mock.mockImplementation(async () => Response.json({ code: 1 }));
    await assert.rejects(fm.health(), /无效响应/);
});

test('模型流正确读取末尾无换行数据，不记录请求正文、凭据或服务错误正文', async (t) => {
    const storage = new Map();
    useSecrets({ get: name => storage.get(name), store: (name, value) => storage.set(name, value) });
    await editCredential('llm');
    const lines = [];
    t.mock.method(console, 'log', (...values) => lines.push(values.join(' ')));
    const network = t.mock.method(global, 'fetch', async () => new Response('data:{"choices":[{"delta":{"content":"末行"}}]}'));
    const llm = new LLMAdapter();
    const messages = [{ role: 'user', content: 'private-prompt' }];
    const chunks = [];
    for await (const chunk of llm.streamChat(messages)) { chunks.push(chunk); }
    assert.deepEqual(chunks, ['末行']);
    network.mock.mockImplementation(async () => new Response('private-error', { status: 503 }));
    await assert.rejects(llm.chat(messages), error => error.message.includes('503') && !error.message.includes('private'));
    assert.doesNotMatch(lines.join(' '), /test-only-value|private-prompt/);
});

test('Plan 下隐藏有副作用的工具，伪造调用、拒绝授权和未信任工作区均不能执行', async () => {
    let executed = 0;
    const registry = new ToolRegistry();
    registry.registerTool({ name: 'bg_run', definition: { function: { name: 'bg_run' } },
        execute: async () => { executed++; return 'ok'; } });
    const call = { function: { name: 'bg_run', arguments: '{}' } };
    assert.equal(registry.getToolDefinitions('plan').length, 0);
    await registry.executeTool(call, 'plan');
    await registry.executeTool(call, 'act');
    vscode.workspace.isTrusted = false;
    await registry.executeTool(call, 'act');
    vscode.workspace.isTrusted = true;
    assert.equal(executed, 0);
});

test('模块树选择的文件可单独分析，不依赖当前编辑器，拒绝工作区外路径', async () => {
    const queries = [];
    registerBubbleCommands(context, {
        functionInfo: async (params) => { queries.push(params); return { data: { functions: [] } }; },
    }, { chat: () => assert.fail('empty index must not call a model') }, () => {});
    const analyze = commands.get('githave-ai.bubbleAnalyze');
    await analyze({ file: 'src/selected.ts', function: 'selected' });
    await analyze({ file: '../other.ts', function: 'outside' });
    assert.deepEqual(queries, [{ project_dir: '/fixture', file_path: 'src/selected.ts', function_name: 'selected' }]);
});

test('停止对话后，迟到的分片不得继续调用工具', async () => {
    let called = 0;
    const registry = { getToolDefinitions: () => [], executeTool: () => { called++; } };
    const model = { async *streamChat() { controller.cancelStream(); yield [{ function: { name: 'late' } }]; } };
    const controller = new ChatController(model, registry, { shouldNag: () => false },
        { microCompact() {}, shouldAutoCompact: () => false }, { drainNotifications: () => [] });
    let done = false;
    await controller.sendMessage('cancel', () => {}, undefined, () => { done = true; }, assert.fail);
    assert.equal(done, true);
    assert.equal(called, 0);
});
