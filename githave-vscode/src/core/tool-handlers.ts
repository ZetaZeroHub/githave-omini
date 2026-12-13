import { ContextBuilder } from './context-builder';
import type { FMClient } from './fm-client';
import type { ToolHandler } from './tool-registry';
import { log } from '../utils/logger';

/**
 * 创建所有内置工具 handlers
 * 每个 handler = { definition, execute } 一体化注册单元
 */
export function createBuiltinHandlers(fmClient: FMClient): ToolHandler[] {
    /** 获取工作区根路径，所有工具共用 */
    const getProjectDir = (): string => {
        const dir = ContextBuilder.getWorkspaceRoot();
        if (!dir) {
            throw new Error('未打开工作区，无法执行工具');
        }
        return dir;
    };

    return [
        // ─── 代码搜索 ───
        {
            name: 'code_search',
            definition: {
                type: 'function',
                function: {
                    name: 'code_search',
                    description: '在项目代码库中搜索函数、模块、代码片段。支持语义搜索、关键词搜索和混合搜索。',
                    parameters: {
                        type: 'object',
                        properties: {
                            query: { type: 'string', description: '搜索查询关键词' },
                            search_mode: { type: 'string', enum: ['semantic', 'keyword', 'hybrid'], description: '搜索模式，默认 hybrid' },
                            limit: { type: 'number', description: '返回结果数量，默认 5' },
                        },
                        required: ['query'],
                    },
                },
            },
            execute: async (args) => {
                const projectDir = getProjectDir();
                log(`[ToolHandler] code_search: mode=${args.search_mode || 'hybrid'}`);
                const result = await fmClient.search({
                    project_dir: projectDir,
                    query: args.query as string,
                    search_mode: (args.search_mode as 'semantic' | 'keyword' | 'hybrid') || 'hybrid',
                    limit: (args.limit as number) || 5,
                });
                return JSON.stringify(result.data, null, 2);
            },
        },

        // ─── 函数列表 ───
        {
            name: 'list_functions',
            definition: {
                type: 'function',
                function: {
                    name: 'list_functions',
                    description: '获取项目中的函数列表概览。',
                    parameters: {
                        type: 'object',
                        properties: {
                            scan: { type: 'boolean', description: '是否只返回统计信息' },
                        },
                    },
                },
            },
            execute: async (args) => {
                const projectDir = getProjectDir();
                log(`[ToolHandler] list_functions: scan=${args.scan}`);
                const result = await fmClient.functions({
                    project_dir: projectDir,
                    scan: args.scan as boolean,
                });
                return JSON.stringify(result.data, null, 2);
            },
        },

        // ─── 索引检查 ───
        {
            name: 'index_check',
            definition: {
                type: 'function',
                function: {
                    name: 'index_check',
                    description: '检查项目指定子路径的索引状态，返回函数数量、文件数量及模块信息。',
                    parameters: {
                        type: 'object',
                        properties: {
                            relative_dir: { type: 'string', description: '要检查的子路径，留空检查整个项目' },
                        },
                    },
                },
            },
            execute: async (args) => {
                const projectDir = getProjectDir();
                log(`[ToolHandler] index_check: relative_dir="${args.relative_dir || ''}"`);
                if (args.relative_dir !== undefined && (typeof args.relative_dir !== 'string' ||
                    /(^[\/\\]|:|(?:^|[\/\\])\.\.(?:$|[\/\\]))/.test(args.relative_dir))) {
                    throw new Error('索引路径必须位于当前工作区。');
                }
                const result = await fmClient.checkIndex({
                    project_dir: projectDir,
                    relative_dir: args.relative_dir as string,
                });
                return JSON.stringify(result.data, null, 2);
            },
        },

        // ─── 模块图谱 ───
        {
            name: 'module_graphs',
            definition: {
                type: 'function',
                function: {
                    name: 'module_graphs',
                    description: '获取项目的模块图谱数据，包含层级结构、网络关系、旭日图等可视化数据。',
                    parameters: {
                        type: 'object',
                        properties: {
                            graph_type: { type: 'string', enum: ['flat', 'hierarchical', 'network', 'sunburst'], description: '图谱类型' },
                        },
                    },
                },
            },
            execute: async (args) => {
                const projectDir = getProjectDir();
                log(`[ToolHandler] module_graphs: type=${args.graph_type || 'all'}`);
                const result = await fmClient.moduleGraphs({
                    project_dir: projectDir,
                    graph_type: args.graph_type as string,
                });
                return JSON.stringify(result.data, null, 2);
            },
        },

        // ─── 函数重要性评级 ───
        {
            name: 'function_ranking',
            definition: {
                type: 'function',
                function: {
                    name: 'function_ranking',
                    description: '计算项目中函数的重要性评分，基于扇入、扇出、深度和复杂度。',
                    parameters: {
                        type: 'object',
                        properties: {},
                    },
                },
            },
            execute: async (_args) => {
                const projectDir = getProjectDir();
                log(`[ToolHandler] function_ranking`);
                const result = await fmClient.ranking({
                    project_dir: projectDir,
                });
                return JSON.stringify(result.data, null, 2);
            },
        },
    ];
}
