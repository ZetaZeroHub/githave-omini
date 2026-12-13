import * as vscode from 'vscode';

/**
 * i18n — 中英双语切换
 *
 * 用法:
 *   import { t } from '../utils/i18n';
 *   t('bubble.complexity')  // → "复杂度" 或 "Complexity"
 *   t('bubble.lineRange', { start: 9, end: 27, lines: 19 })  // → "行 9 – 27（19 行）"
 */

export type Locale = 'zh' | 'en';

let currentLocale: Locale = 'zh';

/** 读取设置中的语言并缓存 */
export function initLocale(): void {
    const config = vscode.workspace.getConfiguration('githave-ai');
    const lang = config.get<string>('language', 'zh');
    currentLocale = (lang === 'en') ? 'en' : 'zh';
}

/** 获取当前语言 */
export function getLocale(): Locale {
    return currentLocale;
}

/** 动态切换语言（配合 onDidChangeConfiguration） */
export function setLocale(locale: Locale): void {
    currentLocale = locale;
}

/**
 * 翻译函数
 * @param key 点分隔的 key，如 'bubble.complexity'
 * @param params 插值参数，如 { count: 3 }
 */
export function t(key: string, params?: Record<string, string | number>): string {
    const dict = currentLocale === 'zh' ? zhCN : enUS;
    let text = getNestedValue(dict, key) || getNestedValue(zhCN, key) || key;

    if (params) {
        for (const [k, v] of Object.entries(params)) {
            text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
        }
    }

    return text;
}

function getNestedValue(obj: Record<string, unknown>, path: string): string {
    const parts = path.split('.');
    let current: unknown = obj;
    for (const part of parts) {
        if (current === null || typeof current !== 'object') { return ''; }
        current = (current as Record<string, unknown>)[part];
    }
    return typeof current === 'string' ? current : '';
}

// ═══════════════════════════════════════════
//  语言包
// ═══════════════════════════════════════════

const zhCN: Record<string, unknown> = {
    bubble: {
        title: '*f*x **{name}** {type}',
        lineRange: '📍 行 {start} – {end}（{lines} 行）',
        complexity: '**复杂度：** {value}',
        depth: '**深度：** {value}',
        fanIn: '**扇入：** {value}',
        fanOut: '**扇出：** {value}',
        score: '**重要性评分：** `{value}`',
        imports: '📥 **导入模块：**',
        calls: '📤 **调用函数：**',
        andMore: '等{count}个',
        sameFuncCount: '*📋 同文件共 {count} 个函数*',
        sendToChat: '💬 发送到聊天',
        deepAnalyze: '🔍 深入分析',
        analyzeCallChain: '分析函数 {name} 的调用链和作用',
        process: '📝 执行流程',
    },
    tree: {
        viewTitleChat: 'AI 聊天',
        viewTitleModuleExplorer: '模块探索',
        indexOverview: '索引概览',
        filesAndFuncs: '{files} 文件 · {funcs} 函数',
        funcsCount: '{count} 函数',
        funcList: '函数列表',
        andMore: '... 还有 {count} 个',
        noIndex: '暂无索引数据，请先构建索引',
        fetchFailed: '⚠️ 获取模块信息失败',
        openFunc: '打开函数',
        buildIndex: '构建索引',
        lines: '行',
        sendToChat: '发送到聊天',
        deepAnalyze: '深入分析',
    },
    commands: {
        sendToChat: '发送到聊天',
        deepAnalyze: '深入分析',
        selectCode: '请选择代码或将光标放在函数名上',
        selectCodeFirst: '请先选择代码',
        analyzing: '🫧 正在分析: {name}',
        analyzeFailed: '分析失败: {error}',
    },
    settings: {
        language: '界面语言',
    },
};

const enUS: Record<string, unknown> = {
    bubble: {
        title: '*f*x **{name}** {type}',
        lineRange: '📍 Line {start} – {end} ({lines} lines)',
        complexity: '**Complexity:** {value}',
        depth: '**Depth:** {value}',
        fanIn: '**Fan-in:** {value}',
        fanOut: '**Fan-out:** {value}',
        score: '**Importance:** `{value}`',
        imports: '📥 **Imports:**',
        calls: '📤 **Calls:**',
        andMore: ' +{count} more',
        sameFuncCount: '*📋 {count} functions in the same file*',
        sendToChat: '💬 Send to Chat',
        deepAnalyze: '🔍 Deep Analysis',
        analyzeCallChain: 'Analyze the call chain and purpose of function {name}',
        process: '📝 Execution Flow',
    },
    tree: {
        viewTitleChat: 'AI Chat',
        viewTitleModuleExplorer: 'Module Explorer',
        indexOverview: 'Index Overview',
        filesAndFuncs: '{files} files · {funcs} functions',
        funcsCount: '{count} functions',
        funcList: 'Function List',
        andMore: '... +{count} more',
        noIndex: 'No index data. Build index first.',
        fetchFailed: '⚠️ Failed to fetch module info',
        openFunc: 'Open Function',
        buildIndex: 'Build Index',
        lines: 'lines',
        sendToChat: 'Send to Chat',
        deepAnalyze: 'Deep Analysis',
    },
    commands: {
        sendToChat: 'Send to Chat',
        deepAnalyze: 'Deep Analysis',
        selectCode: 'Select code or put cursor on a function name',
        selectCodeFirst: 'Select code first',
        analyzing: '🫧 Analyzing: {name}',
        analyzeFailed: 'Analysis failed: {error}',
    },
    settings: {
        language: 'Interface Language',
    },
};
