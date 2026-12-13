import type { ToolHandler } from './tool-registry';
import { log } from '../utils/logger';

/**
 * 技能元数据
 */
interface SkillMeta {
    name: string;
    description: string;
}

/**
 * 已加载的技能
 */
interface LoadedSkill {
    meta: SkillMeta;
    body: string;
}

/**
 * SkillLoader — 两层技能加载 (S05)
 *
 * 核心理念: "用到什么知识，临时加载什么知识"
 *
 * 第一层 (system prompt): 技能名 + 描述 (~100 token/技能)
 * 第二层 (tool_result):   完整技能内容 (~2000 token/技能)
 *
 * 全塞 system prompt 太浪费 — 10 个技能 × 2000 token = 20,000 token
 * 大部分跟当前任务毫无关系。
 */
export class SkillLoader {
    private skills: Map<string, LoadedSkill> = new Map();

    /**
     * 注册内置技能（不依赖文件系统）
     * 适用于 VS Code 扩展中无法直接访问 skills/ 目录的场景
     */
    registerSkill(name: string, description: string, content: string): void {
        this.skills.set(name, {
            meta: { name, description },
            body: content,
        });
        log(`[SkillLoader] 注册技能: ${name}`);
    }

    /**
     * 批量注册技能
     */
    registerSkills(skills: { name: string; description: string; content: string }[]): void {
        for (const s of skills) {
            this.registerSkill(s.name, s.description, s.content);
        }
        log(`[SkillLoader] 共注册 ${this.skills.size} 个技能`);
    }

    /**
     * 第一层：返回所有技能的简短描述（注入 system prompt）
     * 低成本：~100 token/技能
     */
    getDescriptions(): string {
        if (this.skills.size === 0) {
            return '(暂无可用技能)';
        }
        const lines: string[] = [];
        for (const [name, skill] of this.skills) {
            lines.push(`  - ${name}: ${skill.meta.description}`);
        }
        return lines.join('\n');
    }

    /**
     * 第二层：按需返回完整技能内容（通过 tool_result 注入）
     * 高成本：~2000 token/技能
     */
    getContent(name: string): string {
        const skill = this.skills.get(name);
        if (!skill) {
            const available = Array.from(this.skills.keys()).join(', ');
            return `错误: 未知技能 '${name}'。可用技能: ${available || '(无)'}`;
        }
        log(`[SkillLoader] 📚 加载技能: ${name} (${skill.body.length} chars)`);
        return `<skill name="${name}">\n${skill.body}\n</skill>`;
    }

    /**
     * 获取已注册技能数量
     */
    get size(): number {
        return this.skills.size;
    }
}

/**
 * 创建内置技能集
 */
export function createBuiltinSkills(): { name: string; description: string; content: string }[] {
    return [
        {
            name: 'code-review',
            description: '代码审查清单和最佳实践',
            content: `## 代码审查清单

### 代码质量
1. 函数职责单一，不超过 50 行
2. 变量命名清晰，避免缩写
3. 无重复代码，提取公共逻辑
4. 错误处理完善，不吞异常

### 安全性
1. 输入验证和参数校验
2. 无硬编码密钥或敏感信息
3. SQL 参数化查询
4. 文件路径沙箱检查

### 性能
1. 避免 N+1 查询
2. 大列表使用分页
3. 缓存频繁访问的数据
4. 异步处理耗时操作`,
        },
        {
            name: 'git-workflow',
            description: 'Git 工作流、分支策略和提交规范',
            content: `## Git 工作流

### 分支策略
- main: 生产分支，保持可部署
- develop: 开发集成分支
- feature/*: 功能分支，从 develop 创建
- fix/*: 修复分支

### 提交规范 (Conventional Commits)
格式: <type>(<scope>): <description>

类型:
- feat: 新功能
- fix: 修复 bug
- docs: 文档变更
- style: 格式调整
- refactor: 重构
- test: 测试
- chore: 构建/工具

### 合并策略
1. PR 前 rebase 最新 develop
2. Squash merge 到 develop
3. 删除已合并的 feature 分支`,
        },
        {
            name: 'testing',
            description: '测试策略、断言模式和覆盖率标准',
            content: `## 测试策略

### 测试金字塔
1. 单元测试 (70%) — 测试单个函数逻辑
2. 集成测试 (20%) — 测试模块间交互
3. E2E 测试 (10%) — 测试完整用户流程

### 断言模式
- 正向: 验证正确输入产出正确结果
- 负向: 验证错误输入产出正确错误
- 边界: 验证边界值（空值、极大值、零值）

### 覆盖率标准
- 核心业务逻辑: >= 80%
- 工具函数: >= 90%
- UI 组件: >= 50%

### 命名规范
test_[函数名]_[场景]_[预期结果]
例: test_login_invalidPassword_returnsError`,
        },
        {
            name: 'refactoring',
            description: '重构模式和代码改进技巧',
            content: `## 重构模式

### 常用重构手法
1. 提取函数 — 重复代码 → 独立函数
2. 内联变量 — 只用一次的中间变量 → 直接使用
3. 提取类 — 过大的类 → 拆分关注点
4. 移动方法 — 放错位置的方法 → 移到正确的类
5. 替换条件语句 — 复杂 if/else → 策略模式/Map

### 安全重构步骤
1. 确保有测试覆盖
2. 小步修改，每步可编译
3. 每步运行测试
4. 提交可工作的中间状态

### 代码异味
- 过长函数 (> 50 行)
- 过大类 (> 300 行)
- 过长参数列表 (> 4 个)
- 重复代码
- 散弹式修改`,
        },
    ];
}

/**
 * 创建 load_skill 工具 handler (S05)
 */
export function createLoadSkillHandler(skillLoader: SkillLoader): ToolHandler {
    return {
        name: 'load_skill',
        definition: {
            type: 'function',
            function: {
                name: 'load_skill',
                description: '按需加载技能的完整指南。先查看系统提示中的技能列表，确定需要的技能名称，再调用此工具加载。',
                parameters: {
                    type: 'object',
                    properties: {
                        name: {
                            type: 'string',
                            description: '要加载的技能名称',
                        },
                    },
                    required: ['name'],
                },
            },
        },
        execute: async (args) => {
            const name = args.name as string;
            if (!name) {
                return JSON.stringify({ error: '缺少技能名称 (name)' });
            }
            return skillLoader.getContent(name);
        },
    };
}
