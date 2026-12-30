# magpie-pascal-web

通过浏览器登录态（Better Auth Cookie）**直接从 [`https://editor.pascal.app/`](https://editor.pascal.app/) 网页端 AI 对话接口发送请求**的 **[Magpie](https://usemagpie.ai)**（同时兼容 OpenCode 1.x）Provider 插件。零第三方依赖，**无需创建 `sk_live_...` API Key**。

---

## 与 `magpie-pascal`（API Key 版）的区别

| 对比项 | `magpie-pascal-web`（本插件） | `magpie-pascal`（API Key 版） |
| --- | --- | --- |
| 鉴权方式 | 网页登录 Cookie（Better Auth） | `sk_live_...` API Key |
| Provider ID | `pascal-web`（可与 `pascal` 共存） | `pascal` |
| 上游接口 | `/api/ai/scene/workflow` + 网页 AI 线程 | Saved Automations + `/api/v1/responses` |
| 免费每日积分（150/天） | **支持**（网页聊天可用 Free 模型与每日免费额度） | 不支持（仅付费积分） |
| 流式输出 | **全模型原生 SSE 实时流式输出（含 Thinking）** | Automations 需轮询，仅 Architect 流式 |
| 上下文限制 | 无 32 KB 事件上限，且支持全模型同线程增量续传 | Automations 32 KB 上限需临时文件溢出 |
| 多模态附件 | **原生支持图片（`image/*`）与 PDF 附件上传** | 仅文本 |
| 真实积分余额 | **实时读取 `/api/credits` 与套餐/每日额度** | 仅本地统计已用积分 |

---

## 核心特性

- **原生网页端全模式实时流式通道**：直接走 `editor.pascal.app` 网页聊天接口（`appendAiChatUserMessage` + `POST /api/ai/scene/workflow`），即使在 Codex / Claude Code 等带工具模式下也能实时流式输出 `thinking_delta` 与 `text_delta`（内置 `<tool_call>` 前瞻检测，消除黑屏等待且零标签泄漏），支持全部 25 个模型与 4 档 Architect。
- **纯净原文 + 本地隐私保护**：自动剥离 Codex / Claude Code 注入消息里的 `<environment_context>`、`<permissions instructions>`、`<system-reminder>` 等内置 XML 块，既不污染网页端标题与气泡，也不会把本地 `.aws` / `.codex` 等路径传给 Pascal；非编程提问按需跳过工具目录直发干净原话。
- **支持免费每日积分 & 真实余额显示**：无需付费 API Key 即可使用 Free 账号的每日 150 免费积分（以及 Starter / Pro / Max 套餐额度）；Magpie 用量卡片实时展示账号邮箱、套餐剩余积分、每日免费额度、总余额与会话过期时间。
- **Server Action 哈希自动发现与自愈**：内置当前 Next.js Server Action 哈希；当 `editor.pascal.app` 发版导致哈希变化时，插件会自动从实时页面脚本抓取最新哈希与 `x-deployment-id` 并无缝重试。
- **每对话自动独立项目 & 一键清理**：默认每个新对话自动在 `editor.pascal.app` 上创建一个以 `年份-日期-时间-随机代码`（如 `2026-12-29-173245-a9f3k2`）命名的私有 Pascal 项目并持久化映射，支持最高 8 路并发互不触发 `AI_BUSY`；Magpie 卡片提供一键清理旧自动项目（保留最近 3 个，绝不删手动项目）。
- **防 Stage-1 路由降级**：自动识别 Pascal Stage-1 轻量路由器将短消息降级到 `gpt-6-luna` 的情况并自动升级重试，确保实际由你选中的模型（如 `Claude Opus 5.6`、`GPT-6.3 Astra`）执行。
- **高可靠不断连通道**：内置支持 `ECONNRESET` / Socket 中断的 6 次指数退避断点续传（`x-workflow-run-id`）、独立定时器 SSE 心跳保活、流内瞬时故障（90 秒空闲超时 / 保存失败）无感重试、自动清理残留 `AI_BUSY` 锁与已删除项目缓存自愈。
- **本地工具调用桥接（Codex / Claude Code / OpenCode）**：置顶 Codex/Claude Code 核心工具（`exec_command`、`apply_patch`、`Read`、`Edit`、`Bash` 等），采用括号配平 `<tool_call>` 解析器（兼容 `arguments`/`parameters` 及含 `</tool_call>` 的代码内容），并压缩超大工具输出防上下文膨胀。
- **原生图片 / PDF 多模态上传**：自动将用户消息与 `tool_result`（如 Codex `view_image`、Claude Code 读取图片）中的 Base64 图片与 PDF 通过 `/api/projects/{id}/files/uploads` 上传并在重试时自动复用。
- **断连自动停止**：客户端取消请求时立即调用 `POST /api/ai/scene/workflow/stop`，避免后台继续消耗积分。
- **内部辅助请求本地处理**：本地直接响应 Claude Code Auto Mode 分类器、提示建议、标题生成及 Codex 输入框预测请求，节省积分。

---

## 安装

### 方式一：通过 GitHub 直接安装（推荐）

```bash
magpie plugin add github:hanpiye/magpie-pascal-web
```

### 方式二：通过本地目录安装

```bash
magpie plugin add ./magpie-pascal-web
```

或在 Magpie 桌面端打开 **Plugins → Add a plugin**，直接输入 `github:hanpiye/magpie-pascal-web` 或选择本地 `magpie-pascal-web` 目录即可（Provider ID 为 `pascal-web`，可与 `magpie-pascal` 同时安装使用）。

---

## 获取 Cookie 并登录

1. 在浏览器中打开并登录 [`https://editor.pascal.app/`](https://editor.pascal.app/)，确保账号下至少有 1 个项目。
2. 打开浏览器开发者工具（`F12`）：
   - **方式 A（推荐）**：切换到 **Application → Cookies → `https://editor.pascal.app`**，复制 **`__Secure-better-auth.session_token`** 的 **Value**（只需复制值，插件会自动补全 Cookie 名）。
   - **方式 B**：切换到 **Network**，点击任意发往 `editor.pascal.app/api/...` 的请求，复制请求头中的整段 **`Cookie`**。
3. 在 Magpie 中登录：

```bash
magpie plugin login pascal-web
magpie provider test pascal-web
```

登录时插件会立即调用 `/api/auth/get-session` 和 `/api/projects` 校验登录态并自动识别你的邮箱与默认项目。

---

## 支持的模型

默认展示 10 个主力模型（`pascal-web/<模型ID>`）：

| 模型 ID | 显示名称 | 档位 | 上下文 / 输出 |
| --- | --- | --- | --- |
| `pascal-web/claude-opus-5-6` | Claude Opus 5.6 (Pascal Web) | Pro | 1M / 128K |
| `pascal-web/claude-sonnet-5-6` | Claude Sonnet 5.6 (Pascal Web) | **Free** | 1M / 128K |
| `pascal-web/claude-fable-5-2` | Claude Fable 5.2 (Pascal Web) | Pro | 1M / 128K |
| `pascal-web/claude-haiku-5-5` | Claude Sonnet 5.6 Fast (Pascal Web) | **Free** | 1M / 128K |
| `pascal-web/gpt-6-3-astra` | GPT-6.3 Astra (Pascal Web) | Pro | 1.05M / 128K |
| `pascal-web/gpt-6-2-sol` | GPT-6.2 Sol (Pascal Web) | **Free** | 1.05M / 128K |
| `pascal-web/gemini-4-neon` | Gemini 4 Neon (Pascal Web) | Pro | 1.05M / 128K |
| `pascal-web/gemini-helium` | Gemini Helium (Pascal Web) | **Free** | 1.05M / 128K |
| `pascal-web/architect-pro` | Architect Pro (Pascal Web) | Pro | 1M / 128K |
| `pascal-web/architect-high` | Architect High (Pascal Web) | Pro | 1M / 128K |

在 Magpie 的 **Providers → Pascal Web** 开启 **「显示全部 25 个 Pascal 网页端模型」**（`show_all_models`）后，还可额外列出：
`architect-medium`、`architect-low`、`gpt-6-2-astra`、`gpt-6-sol`、`gpt-6-1-terra`、`gpt-6-luna`、`claude-fable-5-1`、`gemini-4-carbon`、`gemini-4-argon`、`deepseek-v4-pro`、`deepseek-v4-1-flash`、`glm-5-4`、`kimi-k3-1-pro`、`amazon-ergo-1-0`、`grok-4-7`。

---

## 配置项

### Magpie 界面开关（Providers → Pascal Web）

| 开关 Key | 默认值 | 说明 |
| --- | --- | --- |
| `project_per_conversation` | `true` | 每个新对话自动在网站创建一个独立私有项目，同对话持续复用，多对话并发不触发 `AI_BUSY` |
| `private_threads` | `false` | 使用私密 AI 线程，不与网页编辑器主聊天记录混用 |
| `new_thread_per_session` | `true` | 按会话隔离独立 AI 线程并增量续传 |
| `include_thinking` | `true` | 流式输出模型思考过程（Anthropic `thinking` 块） |
| `intercept_housekeeping` | `true` | 本地响应分类器、标题生成与输入框预测请求 |
| `auto_recover_busy` | `true` | 遇到 `AI_BUSY` 时自动停止项目上卡住的残留对话并重试 |
| `tool_bridge` | `true` | 为带工具的客户端首轮末尾附带可选本地工具目录（关闭后 100% 纯原样直发，等同网页版） |
| `strict_model_routing` | `true` | 检测到 Stage-1 路由降级到 `conversation/route` 时自动以网页版干净原话在新线程重试 |
| `show_all_models` | `false` | 显示全部 25 个 Pascal 网页端模型 |

### 高级选项 / 环境变量

| 选项 Key | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `origin` | `PASCAL_WEB_ORIGIN` | `https://editor.pascal.app` | Pascal 服务地址 |
| `projectId` | `PASCAL_WEB_PROJECT_ID` | 自动探测 | 默认用于挂载 AI 线程的项目 ID |
| `organizationId` | `PASCAL_WEB_ORG_ID` | 空 | 组织 ID（可选） |
| `projectNamePrefix` | `PASCAL_WEB_PROJECT_PREFIX` | 空（`YYYY-MM-DD-HHmmss-随机码`） | 自动创建新项目时的可选前缀 |
| `maxContextChars` | `PASCAL_WEB_MAX_CONTEXT_CHARS` | `280000` | 单轮最大文本字符数（防止超大上下文触发 90 秒超时） |
| `fullRecentToolTurns` | `PASCAL_WEB_FULL_RECENT_TOOL_TURNS` | `2` | 新线程回放时完整保留的最近工具返回轮数 |
| `maxToolResultChars` | `PASCAL_WEB_MAX_TOOL_RESULT_CHARS` | `32000` | 单条工具输出字符上限（超出时自动保留首 60% + 尾 35%） |

---

## 发布到 Magpie 插件发现页

根据 [Magpie 插件文档](https://usemagpie.ai/docs/plugins)，在 GitHub 仓库设置中添加 **`magpie-plugin`** Topic 后，Magpie 的 **Plugins → Discover → Unofficial, on GitHub** 会在数分钟内自动收录展示。

---

## 本地校验与测试

```bash
npm run check
npm test
```

## 许可

基于 [MIT License](./LICENSE) 开源。
