import { getFMBaseUrl, getFMConfig, readCredential } from '../utils/config';
import { log, logError } from '../utils/logger';

/**
 * FlashMemory HTTP API Client
 * 封装所有与 FM 后端的交互
 */
export class FMClient {

    private async getHeaders(): Promise<Record<string, string>> {
        const headers: Record<string, string> = {
            'Content-Type': 'application/json',
        };
        const fm = getFMConfig();
        const bearer = await readCredential('fm');
        if (bearer) {
            headers.Authorization = 'Bearer ' + bearer;
        } else if (fm.username && fm.password) {
            const credentials = Buffer.from(`${fm.username}:${fm.password}`).toString('base64');
            headers['Authorization'] = `Basic ${credentials}`;
        }
        return headers;
    }

    private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
        const url = `${getFMBaseUrl()}${path}`;
        log(`[FM] ▶ ${method} ${path}`);
        const startTime = Date.now();

        const options: RequestInit = {
            method,
            headers: await this.getHeaders(),
            redirect: 'error',
            signal: AbortSignal.timeout(path === '/api/health' ? 3500 : path === '/api/index' ? 1800000 : 30000),
        };
        if (body) {
            options.body = JSON.stringify(body);
        }

        try {
            const response = await fetch(url, options);
            const elapsed = Date.now() - startTime;
            if (!response.ok) {
                throw new Error([401,403].includes(response.status)
                    ? 'FlashMemory 身份验证失败，请检查访问令牌。'
                    : 'FlashMemory HTTP ' + response.status);
            }
            const data = await response.json() as T & {code?: unknown};
            if (!data || data.code !== 0) { throw new Error('FlashMemory 返回无效响应或操作失败。'); }
            log(`[FM] ◀ ${method} ${path} → ${response.status} (${elapsed}ms)`);
            return data;
        } catch (err) {
            const elapsed = Date.now() - startTime;
            logError(`[FM] ✗ ${method} ${path} failed (${elapsed}ms)`, err);
            throw err;
        }
    }

    /** 健康检查 */
    async health(): Promise<FMResponse> {
        return this.request<FMResponse>('GET', '/api/health');
    }

    async mcpTools(): Promise<Array<{name: string; description: string}>> {
        type Entry = { function?: {name?: string; description?: string} };
        const result = await this.request<FMResponse<{ tools: Entry[] }>>('GET', '/api/tools/mcp');
        if (!Array.isArray(result.data?.tools)) { throw new Error('未找到有效的工具声明。'); }
        return result.data.tools.flatMap(item => {
            const tool = item?.function;
            if (typeof tool?.name !== 'string' || !/^[a-zA-Z0-9._-]{1,120}$/.test(tool.name)) { return []; }
            return [{ name: tool.name, description: String(tool.description || '').slice(0, 250) }];
        });
    }

    /** 代码搜索 */
    async search(params: SearchParams): Promise<FMResponse<SearchResult>> {
        return this.request<FMResponse<SearchResult>>('POST', '/api/search', params);
    }

    /** 获取函数列表 */
    async functions(params: FunctionsParams): Promise<FMResponse<FunctionItem[]>> {
        return this.request<FMResponse<FunctionItem[]>>('POST', '/api/functions', params);
    }

    /** 构建索引 */
    async buildIndex(params: IndexParams): Promise<FMResponse> {
        return this.request<FMResponse>('POST', '/api/index', params);
    }

    /** 增量索引更新 */
    async incrementalIndex(params: IncrementalIndexParams): Promise<FMResponse> {
        return this.request<FMResponse>('POST', '/api/index/incremental', params);
    }

    /** 检查索引 */
    async checkIndex(params: CheckIndexParams): Promise<FMResponse<IndexCheckResult>> {
        return this.request<FMResponse<IndexCheckResult>>('POST', '/api/index/check', params);
    }

    /** 函数信息查询（graph.json 直查，秒级） */
    async functionInfo(params: FunctionInfoParams): Promise<FMResponse<FunctionInfoResult>> {
        return this.request<FMResponse<FunctionInfoResult>>('POST', '/api/function-info', params);
    }

    /** 删除索引 */
    async deleteIndex(params: { project_dir: string; relative_dir?: string }): Promise<FMResponse> {
        return this.request<FMResponse>('DELETE', '/api/index', params);
    }

    /** 获取模块图谱 */
    async moduleGraphs(params: { project_dir: string; graph_type?: string }): Promise<FMResponse> {
        return this.request<FMResponse>('POST', '/api/module-graphs', params);
    }

    /** 异步更新模块图谱 */
    async updateModuleGraphs(params: { project_dir: string; skip_llm?: boolean }): Promise<FMResponse<{ task_id: string; status: string }>> {
        return this.request<FMResponse<{ task_id: string; status: string }>>('POST', '/api/module-graphs/update', params);
    }

    /** 查询模块分析任务状态 */
    async moduleGraphsStatus(params: { task_id?: string; project_dir?: string }): Promise<FMResponse> {
        return this.request<FMResponse>('POST', '/api/module-graphs/status', params);
    }

    /** 函数重要性评级 */
    async ranking(params: RankingParams): Promise<FMResponse<RankingResult>> {
        return this.request<FMResponse<RankingResult>>('POST', '/api/ranking', params);
    }

    /** LLM 分析器 */
    async llmAnalyzer(params: { project_dir: string; relative_dir?: string }): Promise<FMResponse> {
        return this.request<FMResponse>('POST', '/api/llm/analyzer', params);
    }

    /** 列出图谱 */
    async listGraph(params: { project_dir: string; sub_path?: string }): Promise<FMResponse> {
        return this.request<FMResponse>('POST', '/api/listGraph', params);
    }

    /** 设置排除项 */
    async setExclude(params: { project_dir: string; exclude: string[] }): Promise<FMResponse> {
        return this.request<FMResponse>('POST', '/api/exclude', params);
    }

    /** 读取排除项 */
    async readExclude(params: { project_dir: string }): Promise<FMResponse<string[]>> {
        return this.request<FMResponse<string[]>>('POST', '/api/exclude/read', params);
    }
}

// ──── Types ────

export interface FMResponse<T = null> {
    code: number;
    message: string;
    data: T;
}

export interface SearchParams {
    project_dir: string;
    query: string;
    search_mode?: 'semantic' | 'keyword' | 'hybrid';
    limit?: number;
    faiss?: boolean;
}

export interface SearchResult {
    func_res: FunctionMatch[];
    tags: string[];
    funcs: FunctionMatch[];
    modules: ModuleMatch[];
}

export interface FunctionMatch {
    name: string;
    package: string;
    file: string;
    score: number;
    description: string;
    code_snippet: string;
}

export interface ModuleMatch {
    name: string;
    package: string;
    file: string;
    score: number;
    description: string;
    code_snippet: string;
}

export interface FunctionsParams {
    project_dir: string;
    scan?: boolean;
}

export interface FunctionItem {
    name: string;
    package: string;
    file: string;
    scan?: boolean;
}

export interface IndexParams {
    project_dir: string;
    relative_dir?: string;
    Faiss?: boolean;
    exclude?: string[];
}

export interface IncrementalIndexParams {
    project_dir: string;
    branch?: string;
    commit?: string;
    faiss?: boolean;
}

export interface CheckIndexParams {
    project_dir: string;
    relative_dir?: string;
}

export interface IndexCheckResult {
    total_function_count: number;
    total_file_count: number;
    real_file_count: number;
    functions: Record<string, IndexFunctionItem[]>;
    modules: Record<string, { name: string; type: string; path: string; parent_path: string; function_count: number; file_count: number; description: string }[]>;
}

/** 索引中的函数条目（含可选元数据） */
export interface IndexFunctionItem {
    name: string;
    package: string;
    file: string;
    start_line: number;
    end_line: number;
    description: string;
    // 可选元数据（后端可能返回）
    imports?: string[];
    calls?: string[];
    lines?: number;
    function_type?: string;
    fan_in?: number;
    fan_out?: number;
    complexity?: number;
    depth?: number;
    score?: number;
}

export interface RankingParams {
    project_dir: string;
    config?: {
        Alpha?: number;
        Beta?: number;
        Gamma?: number;
        Delta?: number;
    };
}

export interface RankingResult {
    total_functions: number;
    config: { Alpha: number; Beta: number; Gamma: number; Delta: number };
    scores: Record<string, number>;
}

export interface FunctionInfoParams {
    project_dir: string;
    file_path: string;
    package?: string;
    function_name?: string;
}

export interface FunctionInfoItem {
    name: string;
    package: string;
    file: string;
    imports: string[];
    calls: string[];
    start_line: number;
    end_line: number;
    lines: number;
    function_type: string;
    description: string;
    fan_in: number;
    fan_out: number;
    complexity: number;
    depth: number;
    score: number;
}

export interface FunctionInfoResult {
    functions: FunctionInfoItem[];
    total: number;
}
