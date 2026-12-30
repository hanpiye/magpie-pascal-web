import path from "node:path";
import { createPascalWebFetch, isStage1RouterHijack } from "./src/handler.mjs";
import { formatCredits, formatTokens, PascalWebLedger } from "./src/ledger.mjs";
import {
  ALL_MODELS,
  ANTHROPIC_NPM,
  clampEffortForModel,
  configModel,
  DEFAULT_ORIGIN,
  EXTRA_MODELS,
  MODEL_ALIASES,
  PRIMARY_MODELS,
  PROVIDER,
  resolveTargetWorkflow,
  runtimeModel,
} from "./src/models.mjs";
import {
  buildAnthropicUsage,
  buildConversationProjectName,
  buildWebChatInstructions,
  buildWebChatTurnText,
  compactLargeToolOutput,
  createEmptyProjectSceneGraph,
  detectInternalHousekeeping,
  extractUploadableAttachments,
  extractWorkflowUsage,
  extractWorkspaceSlug,
  isConnectivityProbe,
  isTrivialShortGreeting,
  looksLikePascalCannedGreeting,
  looksLikePascalSceneRefusal,
  looksLikeWorkspaceCodingIntent,
  makePascalId,
  makeSceneNodeId,
  normalizeCookieHeader,
  parseAgentOutput,
  sha256,
  stripClientEnvelopeTags,
  summarizeClientTools,
  tryParseJsonDecision,
} from "./src/protocol.mjs";
import {
  buildEditorRouterStateTree,
  buildProjectsRouterStateTree,
  buildSettingsRouterStateTree,
  DEFAULT_SERVER_ACTIONS,
  extractChunkUrlsAndDeployment,
  extractServerReferencesFromJs,
  getWebCredits,
  getWebSession,
  isAutoCreatedProjectName,
  isRetryableTransientError,
  listWebAiModels,
  listWebProjects,
  parseRscActionResponse,
  PascalWebRuntimeState,
  stopWorkflowRun,
  uploadWebChatAttachment,
} from "./src/web-client.mjs";

const EDITOR_URL = "https://editor.pascal.app/";

function normalizeOrigin(raw, fallback = DEFAULT_ORIGIN) {
  const s = String(raw || "").trim();
  if (!s) return fallback;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && u.protocol !== "http:") return fallback;
    return u.origin;
  } catch {
    return fallback;
  }
}

function parseBoolOption(optVal, envVal, fallback) {
  if (typeof optVal === "boolean") return optVal;
  if (typeof optVal === "string") {
    const v = optVal.trim().toLowerCase();
    if (v === "1" || v === "true" || v === "yes") return true;
    if (v === "0" || v === "false" || v === "no") return false;
  }
  if (typeof envVal === "string" && envVal.trim() !== "") {
    const v = envVal.trim().toLowerCase();
    if (v === "0" || v === "false" || v === "no") return false;
    if (v === "1" || v === "true" || v === "yes") return true;
  }
  return fallback;
}

function parseNumberOption(optVal, envVal, fallback, min = 0) {
  const candidate = optVal !== undefined && optVal !== null && optVal !== "" ? optVal : envVal;
  if (candidate === undefined || candidate === null || candidate === "") return fallback;
  const n = Number(candidate);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, n);
}

function formatPlanLabel(tier) {
  const clean = String(tier || "").trim().toLowerCase();
  if (!clean) return "Pascal Web";
  return `Pascal ${clean.charAt(0).toUpperCase()}${clean.slice(1)}`;
}

function createLogger(client) {
  return (level, message, extra) => {
    const text = extra ? `${message} ${JSON.stringify(extra)}` : message;
    if (typeof client?.app?.log === "function") {
      void Promise.resolve(
        client.app.log({
          body: {
            service: "pascal-web",
            level: level === "warn" ? "warn" : level === "error" ? "error" : "info",
            message: text,
          },
        }),
      ).catch(() => {});
    }
  };
}

export async function PascalWebAuthPlugin(input = {}, pluginOptions = {}) {
  const { client, magpie } = input || {};
  const opts = pluginOptions && typeof pluginOptions === "object" ? pluginOptions : {};
  const upstreamFetch = typeof opts._fetch === "function" ? opts._fetch : globalThis.fetch;
  const env = process.env || {};

  const defaults = {
    origin: normalizeOrigin(opts.origin ?? env.PASCAL_WEB_ORIGIN ?? env.PASCAL_API_ORIGIN, DEFAULT_ORIGIN),
    projectId: String(opts.projectId ?? env.PASCAL_WEB_PROJECT_ID ?? "").trim(),
    organizationId: String(opts.organizationId ?? env.PASCAL_WEB_ORG_ID ?? "").trim(),
    projectPerConversation: parseBoolOption(
      opts.projectPerConversation,
      env.PASCAL_WEB_PROJECT_PER_CONVERSATION,
      true,
    ),
    projectNamePrefix: String(opts.projectNamePrefix ?? env.PASCAL_WEB_PROJECT_PREFIX ?? "").trim(),
    strictModelRouting: parseBoolOption(
      opts.strictModelRouting,
      env.PASCAL_WEB_STRICT_MODEL_ROUTING,
      true,
    ),
    toolBridge: parseBoolOption(opts.toolBridge, env.PASCAL_WEB_TOOL_BRIDGE, true),
    privateThreads: parseBoolOption(opts.privateThreads, env.PASCAL_WEB_PRIVATE_THREADS, false),
    newThreadPerSession: parseBoolOption(opts.newThreadPerSession, env.PASCAL_WEB_NEW_THREAD_PER_SESSION, true),
    includeThinking: parseBoolOption(opts.includeThinking, env.PASCAL_WEB_INCLUDE_THINKING, true),
    interceptHousekeeping: parseBoolOption(
      opts.interceptHousekeeping,
      env.PASCAL_WEB_INTERCEPT_HOUSEKEEPING,
      true,
    ),
    autoRecoverBusy: parseBoolOption(opts.autoRecoverBusy, env.PASCAL_WEB_AUTO_RECOVER_BUSY, true),
    showAllModels: parseBoolOption(opts.showAllModels, env.PASCAL_WEB_SHOW_ALL_MODELS, false),
    maxContextChars: parseNumberOption(opts.maxContextChars, env.PASCAL_WEB_MAX_CONTEXT_CHARS, 280000, 32000),
    fullRecentToolTurns: parseNumberOption(opts.fullRecentToolTurns, env.PASCAL_WEB_FULL_RECENT_TOOL_TURNS, 2, 1),
    maxToolResultChars: parseNumberOption(opts.maxToolResultChars, env.PASCAL_WEB_MAX_TOOL_RESULT_CHARS, 32000, 4000),
    pingIntervalMs: parseNumberOption(opts.pingIntervalMs, undefined, 5000, 1),
    busyRetryMs: parseNumberOption(opts.busyRetryMs, undefined, 1500, 1),
    transient5xxMs: parseNumberOption(opts.transient5xxMs, undefined, 2000, 1),
    stage1RetryMs: parseNumberOption(opts.stage1RetryMs, undefined, 350, 0),
    resumeBackoffMs: parseNumberOption(opts.resumeBackoffMs, undefined, 500, 0),
  };

  const readSwitch = (key, fallback) => {
    if (typeof magpie?.option === "function") {
      return magpie.option(PROVIDER, key) === true;
    }
    return fallback;
  };

  const getSettings = (auth) => {
    const md = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {};
    return {
      origin: normalizeOrigin(md.origin, defaults.origin),
      projectId: String(md.projectId || defaults.projectId || "").trim(),
      organizationId: String(md.organizationId || defaults.organizationId || "").trim(),
      funding: { source: "pascal" },
      projectPerConversation: readSwitch("project_per_conversation", defaults.projectPerConversation),
      projectNamePrefix: defaults.projectNamePrefix,
      strictModelRouting: readSwitch("strict_model_routing", defaults.strictModelRouting),
      toolBridge: readSwitch("tool_bridge", defaults.toolBridge),
      privateThreads: readSwitch("private_threads", defaults.privateThreads),
      newThreadPerSession: readSwitch("new_thread_per_session", defaults.newThreadPerSession),
      includeThinking: readSwitch("include_thinking", defaults.includeThinking),
      interceptHousekeeping: readSwitch("intercept_housekeeping", defaults.interceptHousekeeping),
      autoRecoverBusy: readSwitch("auto_recover_busy", defaults.autoRecoverBusy),
      maxContextChars: defaults.maxContextChars,
      fullRecentToolTurns: defaults.fullRecentToolTurns,
      maxToolResultChars: defaults.maxToolResultChars,
      pingIntervalMs: defaults.pingIntervalMs,
      busyRetryMs: defaults.busyRetryMs,
      transient5xxMs: defaults.transient5xxMs,
      stage1RetryMs: defaults.stage1RetryMs,
      resumeBackoffMs: defaults.resumeBackoffMs,
    };
  };

  const log = createLogger(client);
  const ledgerPath =
    typeof opts.ledgerPath === "string"
      ? opts.ledgerPath
      : typeof input?.directory === "string" && input.directory.trim()
        ? path.join(input.directory.trim(), "pascal-web-ledger.json")
        : "";
  const ledger = new PascalWebLedger(ledgerPath, log);
  const state = new PascalWebRuntimeState(log, ledger);

  async function authorizeCookieLogin(inputs, { signal } = {}) {
    const cookieHeader = normalizeCookieHeader(inputs?.cookie);
    if (!cookieHeader) {
      return {
        type: "failed",
        error: "Paste your browser Cookie header or __Secure-better-auth.session_token from https://editor.pascal.app/.",
      };
    }

    const explicitOrigin = String(inputs?.origin || "").trim();
    const origin = normalizeOrigin(explicitOrigin, defaults.origin);
    const explicitProjectId = String(inputs?.projectId || "").trim();
    const explicitOrgId = String(inputs?.organizationId || "").trim();

    try {
      const sess = await getWebSession(origin, cookieHeader, signal, upstreamFetch);
      const email = sess.user?.email || sess.user?.name || sess.user?.id || "";
      const userId = sess.user?.id || "";

      const projects = await listWebProjects(origin, cookieHeader, signal, upstreamFetch).catch(() => []);
      if (explicitProjectId && projects.length > 0) {
        const matched = projects.find((p) => (p.projectId || p.id) === explicitProjectId);
        if (!matched) {
          return {
            type: "failed",
            error: `Project ${explicitProjectId} was not found in your Pascal account.`,
          };
        }
      }

      const metadata = {
        ...(email ? { email } : {}),
        ...(userId ? { userId } : {}),
        ...(explicitProjectId ? { projectId: explicitProjectId } : {}),
        ...(explicitOrgId ? { organizationId: explicitOrgId } : {}),
        ...(explicitOrigin ? { origin } : {}),
      };
      return { type: "success", key: cookieHeader, metadata };
    } catch (err) {
      return {
        type: "failed",
        error: err?.message || "Failed to verify Pascal Web session Cookie.",
      };
    }
  }

  return {
    async config(cfg) {
      cfg.provider ??= {};
      const was = cfg.provider[PROVIDER] ?? {};
      const baseModels = defaults.showAllModels ? ALL_MODELS : PRIMARY_MODELS;
      cfg.provider[PROVIDER] = {
        name: "Pascal Web",
        npm: ANTHROPIC_NPM,
        api: `${defaults.origin}/v1`,
        website: EDITOR_URL,
        keysUrl: EDITOR_URL,
        ...was,
        models: {
          ...Object.fromEntries(baseModels.map((m) => [m.id, configModel(m)])),
          ...(was.models ?? {}),
        },
      };
    },

    auth: {
      provider: PROVIDER,
      keysUrl: EDITOR_URL,
      maxConcurrency: 8,
      options: [
        {
          key: "project_per_conversation",
          label: "Create a new Pascal project per conversation",
          description:
            "Automatically create a dedicated private Pascal project on editor.pascal.app for each new conversation so parallel chats never hit AI_BUSY locks.",
          default: defaults.projectPerConversation,
          labels: { zh: "每个新对话自动创建新项目" },
          descriptions: {
            zh: "每个新对话自动在 editor.pascal.app 上创建一个独立私有项目，同对话持续复用，多对话并发互不冲突（避免 AI_BUSY）。",
          },
        },
        {
          key: "private_threads",
          label: "Use private AI threads",
          description:
            "Create private threads inside the Pascal project so Magpie conversations stay separate from the editor's main chat thread.",
          default: defaults.privateThreads,
          labels: { zh: "使用私密 AI 对话线程" },
          descriptions: {
            zh: "在 Pascal 项目中创建私密 AI 线程，不与网页编辑器主聊天记录混在一起。",
          },
        },
        {
          key: "new_thread_per_session",
          label: "Isolate AI thread per session",
          description:
            "Allocate a dedicated Pascal AI thread per conversation session and continue it incrementally across turns for prompt-cache reuse.",
          default: defaults.newThreadPerSession,
          labels: { zh: "按会话隔离 AI 线程并增量续传" },
          descriptions: {
            zh: "每个对话会话分配独立 Pascal AI 线程，同会话多轮自动增量续传并复用服务端缓存。",
          },
        },
        {
          key: "include_thinking",
          label: "Stream model reasoning (thinking)",
          description:
            "Forward reasoning deltas from Pascal Web models as Anthropic thinking blocks.",
          default: defaults.includeThinking,
          labels: { zh: "流式输出思考过程（Thinking）" },
          descriptions: {
            zh: "将 Pascal 网页端模型返回的推理思考内容实时转换为 Anthropic thinking 块。",
          },
        },
        {
          key: "intercept_housekeeping",
          label: "Handle classifiers & prompt predictions locally",
          description:
            "Answer Claude Code Auto Mode classifiers, title generators, and Codex composer predictions locally without spending Pascal credits.",
          default: defaults.interceptHousekeeping,
          labels: { zh: "本地处理分类器与提示词预测" },
          descriptions: {
            zh: "本地直接响应 Claude Code Auto Mode 分类器、标题生成与 Codex 输入框预测，节省 Pascal 积分。",
          },
        },
        {
          key: "auto_recover_busy",
          label: "Auto-recover stuck AI_BUSY locks",
          description:
            "Automatically stop an orphaned/stuck active invocation on the Pascal project when AI_BUSY is returned, then retry cleanly.",
          default: defaults.autoRecoverBusy,
          labels: { zh: "自动解除卡住的 AI_BUSY 占用锁" },
          descriptions: {
            zh: "遇到 AI_BUSY 时自动检测并停止项目上残留的未完成对话，然后自动重试。",
          },
        },
        {
          key: "tool_bridge",
          label: "Enable local CLI tool bridge",
          description:
            "Append an optional local tool catalog on turn 1 when clients (Codex / Claude Code) attach tools. Disable to send 100% raw prompts identical to the Pascal Web UI.",
          default: defaults.toolBridge,
          labels: { zh: "启用本地工具调用桥接（关闭则纯原样直发）" },
          descriptions: {
            zh: "在 Codex / Claude Code 等带工具的客户端首轮末尾附带可选本地工具目录；关闭后完全等同于在网页版直接输入原话。",
          },
        },
        {
          key: "strict_model_routing",
          label: "Prevent Stage-1 fast-router downgrade",
          description:
            "Detect when Pascal's Stage-1 conversation router short-circuits to gpt-6-luna instead of your selected model, and automatically escalate so the real selected model answers.",
          default: defaults.strictModelRouting,
          labels: { zh: "防止路由降级（确保使用所选模型）" },
          descriptions: {
            zh: "当 Pascal Stage-1 轻量路由器把短消息劫持降级到 gpt-6-luna 时自动检测并升级重试，确保由你选择的真实模型回答。",
          },
        },
        {
          key: "show_all_models",
          label: "Show all 25 Pascal Web models",
          description:
            "Show all models supported by editor.pascal.app (GPT-6.x, Gemini 4, DeepSeek V4, GLM 5.4, Kimi K3.1, Grok 4.7, Amazon Ergo, Architect Low/Medium).",
          default: defaults.showAllModels,
          filtersModels: true,
          labels: { zh: "显示全部 25 个 Pascal 网页端模型" },
          descriptions: {
            zh: "显示 editor.pascal.app 支持的全部模型（GPT-6.x、Gemini 4、DeepSeek V4、GLM 5.4、Kimi K3.1、Grok 4.7、Amazon Ergo 及全档位 Architect）。",
          },
        },
      ],
      methods: [
        {
          type: "api",
          label: "Pascal Web Cookie / Session Token (verified)",
          labels: { zh: "Pascal 网页 Cookie / Session Token（推荐）" },
          prompts: [
            {
              type: "password",
              key: "cookie",
              message:
                "Paste browser Cookie header or __Secure-better-auth.session_token value from editor.pascal.app",
              messages: {
                zh: "粘贴从 editor.pascal.app 复制的 Cookie 或 __Secure-better-auth.session_token 值",
              },
              placeholder: "__Secure-better-auth.session_token=…",
              validate: (v) =>
                normalizeCookieHeader(v) ? undefined : "Enter a valid Pascal Web Cookie or session token",
            },
          ],
          authorize: authorizeCookieLogin,
        },
        {
          type: "api",
          label: "Pascal Web Cookie (custom project / org / origin)",
          labels: { zh: "Pascal 网页 Cookie（高级：指定项目 / 组织 / 地址）" },
          prompts: [
            {
              type: "password",
              key: "cookie",
              message: "Browser Cookie header or __Secure-better-auth.session_token",
              messages: { zh: "网页 Cookie 或 __Secure-better-auth.session_token 值" },
              placeholder: "__Secure-better-auth.session_token=…",
              validate: (v) =>
                normalizeCookieHeader(v) ? undefined : "Enter a valid Pascal Web Cookie or session token",
            },
            {
              type: "text",
              key: "projectId",
              message: "Project ID (optional, auto-detected from your projects if blank)",
              messages: { zh: "默认项目 ID（可选，留空自动选择账号内项目）" },
              placeholder: "project_…",
              required: false,
            },
            {
              type: "text",
              key: "organizationId",
              message: "Organization ID (optional, for team credit pool)",
              messages: { zh: "组织 ID（可选，仅团队额度池需要）" },
              placeholder: "org_…",
              required: false,
            },
            {
              type: "text",
              key: "origin",
              message: "Pascal Web origin (optional)",
              messages: { zh: "Pascal 服务地址（可选，默认 https://editor.pascal.app）" },
              placeholder: DEFAULT_ORIGIN,
              required: false,
              validate: (v) => {
                const s = String(v ?? "").trim();
                if (!s) return undefined;
                try {
                  const u = new URL(s);
                  return u.protocol === "https:" || u.protocol === "http:" ? undefined : "Enter an http(s) URL";
                } catch {
                  return "Enter a valid URL";
                }
              },
            },
          ],
          authorize: authorizeCookieLogin,
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "api" || !auth.key) return {};
        const settings = getSettings(auth);
        return {
          baseURL: `${settings.origin}/v1`,
          apiKey: "pascal-web",
          fetch: createPascalWebFetch({
            getAuth,
            state,
            getSettings,
            upstreamFetch,
          }),
        };
      },

      async usage(getAuth) {
        const auth = await getAuth();
        const cookieHeader = normalizeCookieHeader(auth?.type === "api" ? auth.key : "");
        if (!cookieHeader) {
          return { error: "Not signed in", signIn: "kept" };
        }
        const settings = getSettings(auth);
        const origin = settings.origin;
        const cookieHash = sha256(cookieHeader);
        const acct = ledger.getAccount(cookieHash);
        const signal = AbortSignal.timeout(12000);

        const actions = magpie?.cardActions
          ? [
              {
                id: "stop-active",
                label: "Stop active / unlock busy project",
                labels: { zh: "解除项目占用（停止进行中的对话）" },
              },
              {
                id: "cleanup-projects",
                label: "Clean up old auto-created projects (keep 3)",
                labels: { zh: "清理自动创建的旧对话项目（保留最近 3 个）" },
                confirm:
                  "Delete older auto-created Pascal chat projects (keeping the 3 most recent; manual projects are never touched)?",
                confirms: {
                  zh: "确认删除较早自动创建的对话项目？（保留最近 3 个，绝不会删除你手动创建的 3D 项目）",
                },
              },
              {
                id: "refresh-actions",
                label: "Refresh web action hashes",
                labels: { zh: "刷新网页 Action 哈希" },
              },
              {
                id: "reset-credits",
                label: "Reset local spent counter",
                labels: { zh: "重置本地已用统计" },
                confirm: "Reset the local spent-credits counter for this Pascal Web session?",
                confirms: { zh: "确认清空当前 Pascal 网页会话的本地已用积分统计？" },
              },
            ]
          : undefined;

        const buildLocalWindows = () => {
          const wins = [];
          wins.push({
            name: "Today spent (local)",
            display: `${formatCredits(acct.todayCredits)} credits · ${acct.todayRuns} run${acct.todayRuns === 1 ? "" : "s"}`,
            aside: true,
          });
          const cachePart =
            acct.totalInputTokens > 0 && acct.totalCachedTokens > 0
              ? ` · cache ${((acct.totalCachedTokens / acct.totalInputTokens) * 100).toFixed(1)}%`
              : "";
          wins.push({
            name: "Total spent (local)",
            display: `${formatCredits(acct.totalCredits)} credits · ${acct.totalRuns} run${acct.totalRuns === 1 ? "" : "s"}${cachePart}`,
            aside: true,
          });
          return wins;
        };

        try {
          const sess = await getWebSession(origin, cookieHeader, signal, upstreamFetch);
          const email = sess.user?.email || acct.email || auth?.metadata?.email || "";
          const expiresAt = sess.session?.expiresAt || null;

          const [creditsRes, detailsRes, projectsRes] = await Promise.allSettled([
            getWebCredits(
              origin,
              cookieHeader,
              { projectId: settings.projectId, organizationId: settings.organizationId },
              signal,
              upstreamFetch,
            ),
            state.fetchWorkspaceUsageDetails({ origin, cookieHeader, signal, upstreamFetch }),
            listWebProjects(origin, cookieHeader, signal, upstreamFetch),
          ]);

          const credits = creditsRes.status === "fulfilled" ? creditsRes.value : null;
          const details = detailsRes.status === "fulfilled" ? detailsRes.value : {};
          const projects = projectsRes.status === "fulfilled" ? projectsRes.value : [];

          const wsUsage = details?.workspaceUsage || null;
          const creditPools = details?.creditPools || null;
          const planLabel = formatPlanLabel(wsUsage?.plan?.tier);

          const windows = [];
          const planCredits = wsUsage?.credits?.plan;
          if (
            planCredits &&
            typeof planCredits.total === "number" &&
            planCredits.total > 0 &&
            typeof planCredits.left === "number"
          ) {
            const used = Math.max(0, planCredits.total - planCredits.left);
            windows.push({
              name: `${planLabel} credits`,
              amount: Number(used.toFixed(2)),
              limit: planCredits.total,
              unit: "credits",
              ...(planCredits.resetsAt ? { resetsAt: planCredits.resetsAt } : {}),
              display: `${formatCredits(planCredits.left)} / ${formatCredits(planCredits.total)} credits left`,
            });
          }

          const personalPool = creditPools?.personal || creditPools;
          if (
            personalPool &&
            typeof personalPool.dailyAllowance === "number" &&
            personalPool.dailyAllowance > 0 &&
            typeof personalPool.freeRemaining === "number"
          ) {
            const freeUsed = Math.max(0, personalPool.dailyAllowance - personalPool.freeRemaining);
            windows.push({
              name: "Free daily credits",
              amount: Number(freeUsed.toFixed(2)),
              limit: personalPool.dailyAllowance,
              unit: "credits",
              display: `${formatCredits(personalPool.freeRemaining)} / ${formatCredits(personalPool.dailyAllowance)} left today`,
            });
          }

          if (credits && typeof credits.total === "number") {
            const boughtLeft = wsUsage?.credits?.bought?.left;
            const boughtPart =
              typeof boughtLeft === "number" && boughtLeft > 0
                ? ` · ${formatCredits(boughtLeft)} bought`
                : "";
            windows.push({
              name: "Available balance",
              display: credits.unlimited
                ? "Unlimited"
                : `${formatCredits(credits.total)} credits${boughtPart}`,
              aside: true,
            });
          }

          windows.push(...buildLocalWindows());

          const metaParts = [`${projects.length} project${projects.length === 1 ? "" : "s"}`];
          if (expiresAt) {
            const d = new Date(expiresAt);
            if (!Number.isNaN(d.getTime())) {
              metaParts.push(`session exp ${d.toISOString().slice(0, 10)}`);
            }
          }
          windows.push({
            name: "Web session",
            display: metaParts.join(" · "),
            aside: true,
          });

          const balanceLabel = credits?.unlimited
            ? "Unlimited"
            : typeof credits?.total === "number"
              ? `${formatCredits(credits.total)} cr`
              : `${formatCredits(acct.totalCredits)} cr used`;

          return {
            plan: planLabel,
            ...(email ? { user: email } : {}),
            balance: balanceLabel,
            signIn: "renewed",
            windows,
            ...(actions ? { actions } : {}),
          };
        } catch (err) {
          const expired = err?.httpStatus === 401;
          return {
            plan: "Pascal Web",
            ...(acct.email || auth?.metadata?.email ? { user: acct.email || auth.metadata.email } : {}),
            balance: `${formatCredits(acct.totalCredits)} cr used`,
            error: err?.message || "Unable to verify Pascal Web session",
            signIn: expired ? "expired" : "kept",
            windows: buildLocalWindows(),
            ...(actions ? { actions } : {}),
          };
        }
      },

      async action(getAuth, _provider, { id } = {}) {
        const auth = await getAuth();
        const cookieHeader = normalizeCookieHeader(auth?.type === "api" ? auth.key : "");
        if (!cookieHeader) {
          throw new Error("Not signed in");
        }
        const settings = getSettings(auth);

        if (id === "stop-active") {
          state.cancelAllInFlight();
          const cookieHash = sha256(cookieHeader);
          const candidateIds = state.getRecentProjectIds(settings.origin, cookieHash, 5);
          const defaultPid = await state
            .resolveProjectId({
              origin: settings.origin,
              cookieHeader,
              accountDefaults: { projectId: settings.projectId },
              signal: AbortSignal.timeout(15000),
              upstreamFetch,
            })
            .catch(() => "");
          if (defaultPid && !candidateIds.includes(defaultPid)) {
            candidateIds.push(defaultPid);
          }

          const clearedIds = [];
          for (const pid of candidateIds) {
            const res = await state.clearBusyProjectInvocation({
              origin: settings.origin,
              cookieHeader,
              projectId: pid,
              signal: AbortSignal.timeout(15000),
              upstreamFetch,
            });
            if (res.cleared) clearedIds.push(pid);
          }
          const primaryPid = candidateIds[0] || defaultPid || "project";
          return {
            message:
              clearedIds.length > 0
                ? `Cleared active invocation on ${clearedIds.length === 1 ? `project ${clearedIds[0]}` : `${clearedIds.length} projects (${clearedIds.join(", ")})`}`
                : `No stuck invocation found on project ${primaryPid}`,
            messages: {
              zh:
                clearedIds.length > 0
                  ? `已停止 ${clearedIds.length} 个项目上卡住的对话并解除占用（${clearedIds.join(", ")}）`
                  : `最近 ${candidateIds.length || 1} 个项目当前均未检测到进行中的对话`,
            },
          };
        }
        if (id === "cleanup-projects") {
          const res = await state.cleanupAutoCreatedProjects({
            origin: settings.origin,
            cookieHeader,
            keepRecent: 3,
            signal: AbortSignal.timeout(30000),
            upstreamFetch,
          });
          return {
            message: `Deleted ${res.deleted.length} old auto-created project(s) (kept ${res.kept})`,
            messages: {
              zh: `已清理 ${res.deleted.length} 个旧的自动对话项目（保留最近 ${res.kept} 个）`,
            },
          };
        }
        if (id === "reset-credits") {
          ledger.resetAccount(sha256(cookieHeader));
          return {
            message: "Reset local credit counter for this Pascal Web session",
            messages: { zh: "已重置当前 Pascal 网页会话的本地积分统计" },
          };
        }
        if (id === "refresh-actions") {
          state.clearOriginActions(settings.origin);
          await state
            .discoverServerActions({
              origin: settings.origin,
              cookieHeader,
              pagePath: "/projects",
              wantedActions: ["createProject", "deleteProject"],
              signal: AbortSignal.timeout(15000),
              upstreamFetch,
            })
            .catch(() => null);
          const pid = await state
            .resolveProjectId({
              origin: settings.origin,
              cookieHeader,
              accountDefaults: { projectId: settings.projectId },
              signal: AbortSignal.timeout(15000),
              upstreamFetch,
            })
            .catch(() => "");
          if (pid) {
            await state.discoverServerActions({
              origin: settings.origin,
              cookieHeader,
              pagePath: `/editor/${encodeURIComponent(pid)}`,
              wantedActions: ["appendAiChatUserMessage", "startNewProjectAiThread", "loadProjectAiThreadHistory"],
              signal: AbortSignal.timeout(15000),
              upstreamFetch,
            });
          }
          const count = Object.keys(state.getOriginActionState(settings.origin).actions || {}).length;
          return {
            message: `Refreshed ${count} Pascal Web Server Action hashes`,
            messages: { zh: `已刷新 ${count} 个 Pascal 网页端 Server Action 哈希` },
          };
        }
        throw new Error(`Unknown action: ${id}`);
      },
    },

    provider: {
      id: PROVIDER,
      async models(_provider, { auth } = {}) {
        const showAll = readSwitch("show_all_models", defaults.showAllModels);
        const settings = getSettings(auth);
        const apiUrl = `${settings.origin}/v1`;
        const list = showAll ? ALL_MODELS : PRIMARY_MODELS;
        return Object.fromEntries(list.map((m) => [m.id, runtimeModel(m, apiUrl)]));
      },
    },

    "chat.headers": async (reqInput, output) => {
      if (reqInput?.model?.providerID === PROVIDER && reqInput?.sessionID) {
        output.headers["x-pascal-web-session"] = reqInput.sessionID;
      }
    },
  };
}

export const _internal = {
  PROVIDER,
  DEFAULT_ORIGIN,
  ANTHROPIC_NPM,
  PRIMARY_MODELS,
  EXTRA_MODELS,
  ALL_MODELS,
  MODEL_ALIASES,
  DEFAULT_SERVER_ACTIONS,
  configModel,
  runtimeModel,
  clampEffortForModel,
  resolveTargetWorkflow,
  PascalWebLedger,
  PascalWebRuntimeState,
  createPascalWebFetch,
  isStage1RouterHijack,
  formatCredits,
  formatTokens,
  normalizeCookieHeader,
  makePascalId,
  makeSceneNodeId,
  createEmptyProjectSceneGraph,
  extractWorkspaceSlug,
  buildConversationProjectName,
  parseRscActionResponse,
  extractServerReferencesFromJs,
  extractChunkUrlsAndDeployment,
  buildEditorRouterStateTree,
  buildProjectsRouterStateTree,
  buildSettingsRouterStateTree,
  getWebSession,
  getWebCredits,
  listWebProjects,
  listWebAiModels,
  uploadWebChatAttachment,
  stopWorkflowRun,
  buildAnthropicUsage,
  buildWebChatInstructions,
  buildWebChatTurnText,
  compactLargeToolOutput,
  detectInternalHousekeeping,
  extractUploadableAttachments,
  extractWorkflowUsage,
  isConnectivityProbe,
  isRetryableTransientError,
  isTrivialShortGreeting,
  looksLikePascalCannedGreeting,
  looksLikePascalSceneRefusal,
  looksLikeWorkspaceCodingIntent,
  isAutoCreatedProjectName,
  stripClientEnvelopeTags,
  parseAgentOutput,
  sha256,
  summarizeClientTools,
  tryParseJsonDecision,
};
