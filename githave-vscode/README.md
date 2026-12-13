# GitHave AI for VS Code

![GitHave](https://raw.githubusercontent.com/ZetaZeroHub/githave-omini/main/githave-vscode/media/logo.png)

从编辑器选中一段代码，发送到 GitHave 聊天。选区会先放进输入框，按 Enter 后才发送。也可以从模块树展开文件，按函数跳到定义，查看索引中的调用关系。

[GitHave IDE 门户](https://githave.com/home#ide) · [版本与下载](https://github.com/ZetaZeroHub/githave-omini/releases) · [FlashMemory](https://github.com/ZetaZeroHub/FlashMemory)

## 开始使用

1. 在 VS Code 1.107 或更高版本中运行“扩展：从 VSIX 安装”，选择安装包，再打开受信任的本地工作区。
2. 在活动栏打开 GitHave AI。点击顶部版本号，可查看连接设置、内置 Skill、MCP 清单和版本下载。
3. 如需索引，先运行自己的 FlashMemory HTTP 服务。默认连接 localhost 的 5532 端口。使用 GitHave 桌面端的本地服务时，请先确认实际监听端口，常见配置为 5566。在设置中修改 `githave-ai.fm.host` 和 `githave-ai.fm.port`，再按需执行“GitHave AI: 设置 FlashMemory 访问令牌”。
4. 运行“GitHave AI: Build Code Index”。索引完成后，在“模块探索”中展开文件查看函数。增量更新默认关闭，可通过 `githave-ai.fm.autoIndex` 开启。
5. 如需模型对话，请先在设置中核对兼容 OpenAI 的服务地址和模型，再运行“GitHave AI: 设置模型密钥”。更换服务地址后需单独设置对应密钥。

## Skill 和 MCP

- “GitHave AI: 选择内置 Skill”直接打开 code-review、git-workflow、testing 或 refactoring 的完整指南。模型也可以通过 load_skill 按需读取这些内容。
- “GitHave AI: 查看 FlashMemory MCP 工具清单”读取当前服务的 `GET /api/tools/mcp`。它只展示服务导出的函数声明。需要独立的标准输入输出 MCP 服务时，请查看 [FlashMemory Python 入口](https://github.com/ZetaZeroHub/FlashMemory/blob/master/pip-package/flashmemory/mcp_server.py)。插件不会自动安装或启动该进程。

## 数据与操作边界

- 聊天会发送当前问题、文件上下文和选区或光标附近代码给所配置的模型。深度分析会发送函数元数据。请事先确认服务地址和代码的共享范围。模型和索引服务可能计费。
- 新凭据使用 VS Code 密钥存储，按服务地址区分。旧版用户级 API Key 和 FlashMemory Basic Auth 仍可读取。若曾在设置中保存明文密钥，请迁移后自行移除旧值。使用远程服务前，应确认传输与访问保护，默认 FlashMemory 协议为本地 HTTP。
- Plan 模式开放查询、技能和待办整理。Act 模式下，模型发起后台命令、工作树创建或删除、子任务及队友委派时会要求确认。请仔细核对命令。停止当前回复不会撤回已完成的操作或独立后台任务。
- 聊天历史保存在当前工作区的扩展状态中。任务、团队和工作树数据位于工作区的 `.githave` 目录。多根工作区目前使用首个目录。
