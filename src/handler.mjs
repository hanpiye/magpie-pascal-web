import { resolveTargetWorkflow } from "./models.mjs";
import {
  anthropicErrorResponse,
  buildConversationProjectName,
  buildToolMetaMap,
  buildWebChatTurnText,
  detectInternalHousekeeping,
  emitAnthropicBlocks,
  encodeSse,
  extractEarliestUserGoal,
  extractLatestUserGoal,
  extractStableMessageText,
  extractSystemText,
  extractTextFromContent,
  extractUploadableAttachments,
  extractWorkflowUsage,
  extractWorkspaceContextLines,
  getTopClientToolNames,
  isCompactedContinuation,
  isConnectivityProbe,
  isTrivialShortGreeting,
  looksLikePascalCannedGreeting,
  looksLikePascalSceneRefusal,
  looksLikeWorkspaceCodingIntent,
  makePascalId,
  mapStatusToAnthropicErrorType,
  messageHasToolResult,
  normalizeCookieHeader,
  parseAgentOutput,
  randomHex,
  sha256,
  syntheticAnthropicResponse,
} from "./protocol.mjs";
import {
  getWebCredits,
  getWebSession,
  isRetryableTransientError,
  makeWebHeaders,
  makeWebHttpError,
  sleep,
  stopWorkflowRun,
  uploadWebChatAttachment,
} from "./web-client.mjs";

function safeDecodeHeader(val) {
  if (!val) return "";
  try {
    return decodeURIComponent(val);
  } catch {
    return String(val);
  }
}

async function readRequestJson(input, init) {
  let raw = "";
  if (init?.body !== undefined && init?.body !== null) {
    if (typeof init.body === "string") {
      raw = init.body;
    } else if (init.body instanceof Uint8Array || Buffer.isBuffer(init.body)) {
      raw = Buffer.from(init.body).toString("utf8");
    } else if (init.body instanceof ArrayBuffer) {
      raw = Buffer.from(init.body).toString("utf8");
    } else if (typeof init.body.text === "function") {
      raw = await init.body.text();
    } else {
      raw = String(init.body);
    }
  } else if (input instanceof Request) {
    raw = await input.clone().text();
  }
  const trimmed = raw.trim();
  if (!trimmed) return {};
  return JSON.parse(trimmed);
}

function readRequestHeaders(input, init) {
  const h = new Headers();
  if (input instanceof Request) {
    input.headers.forEach((v, k) => h.set(k, v));
  }
  if (init?.headers) {
    new Headers(init.headers).forEach((v, k) => h.set(k, v));
  }
  return h;
}

function handleCountTokens(body) {
  const sys = extractSystemText(body.system);
  const msgText = Array.isArray(body.messages)
    ? body.messages.map((m) => extractTextFromContent(m.content)).join("\n")
    : "";
  return new Response(
    JSON.stringify({ input_tokens: Math.max(1, Math.ceil((sys.length + msgText.length) / 4)) }),
    {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    },
  );
}

async function handleVerifyProbe({ origin, cookieHeader, body, settings, state, signal, upstreamFetch }) {
  try {
    const sess = await getWebSession(origin, cookieHeader, signal, upstreamFetch);
    const credits = await getWebCredits(
      origin,
      cookieHeader,
      { organizationId: settings.organizationId },
      signal,
      upstreamFetch,
    ).catch(() => null);
    state.log("info", "Pascal Web connectivity probe verified", {
      email: sess.user?.email || null,
      creditsTotal: credits?.total ?? null,
    });
    return syntheticAnthropicResponse(body.model || "claude-sonnet-5-6", "OK", false);
  } catch (err) {
    const status = err.httpStatus || 502;
    state.log("error", "Pascal Web connectivity probe failed", { status, error: err.message });
    return anthropicErrorResponse(
      status,
      mapStatusToAnthropicErrorType(status, err.pascalCode),
      `Cannot verify Pascal Web session: ${err.message}`,
      status === 403 ? { "x-magpie-sign-in": "kept" } : {},
    );
  }
}

/**
 * Detects whether Pascal's Stage-1 lightweight conversation router (`gpt-6-luna` /
 * `community/editor/conversation/route`) short-circuited the turn instead of dispatching
 * to the user's selected primary model (`claude-opus-5-6`, `gpt-6-3-astra`, etc.).
 */
export function isStage1RouterHijack(outcome, target) {
  if (!outcome || !target) return false;
  const targetId = String(target.modelId || "").toLowerCase();
  if (!targetId || targetId === "gpt-6-luna") return false;

  const actualModelRaw = String(outcome.invocationSummary?.model?.modelId || "").toLowerCase();
  const actualModel = actualModelRaw.replace(/^[^/:]+[/:]/, "");
  const promptKey = String(outcome.invocationSummary?.promptKey || "").toLowerCase();
  const inTok = outcome.invocationSummary?.totalUsage?.inputTokens ?? 0;
  const effortRequested = outcome.startMeta?.effort?.requested;
  const effortApplied = outcome.startMeta?.effort?.applied;

  if (actualModel && actualModel !== targetId) {
    return true;
  }
  if (promptKey.includes("conversation/route")) {
    return true;
  }
  if (
    target.engine === "model" &&
    target.effort &&
    target.effort !== "off" &&
    effortRequested &&
    !effortApplied &&
    inTok > 0 &&
    inTok < 18000
  ) {
    return true;
  }
  return false;
}

/**
 * Consumes Pascal Web's Vercel AI UI Message Stream v1 (`text/event-stream`),
 * streaming live Anthropic SSE `thinking_delta` and `text_delta` events in both
 * pure-chat AND tool-enabled modes:
 * - When `deferLiveUntilConfirmed` is true (reasoning model with strict routing),
 *   waits for the first `reasoning-delta` before unlocking live streaming so a
 *   Stage-1 `conversation/route` hijack never leaks to the client.
 * - When `toolAwareStream` is true, streams `thinking_delta` and plain-text prose
 *   in real time while holding a tiny lookahead window for `<tool_call>` or
 *   structured JSON (`{"mode":...}` / ```` ```json ````) so raw tool markup never
 *   leaks and is cleanly parsed into Anthropic `tool_use` blocks at stream end.
 */
async function consumeWorkflowSse({
  upstream,
  origin,
  cookieHeader,
  projectId,
  threadId,
  invocationId,
  allowLiveStream,
  deferLiveUntilConfirmed = false,
  toolAwareStream = false,
  includeThinking,
  emit,
  onPing,
  pingIntervalMs,
  resumeBackoffMs = 500,
  maxResumeAttempts = 6,
  signal,
  upstreamFetch,
  log,
}) {
  let streamedText = "";
  let streamedThinking = "";
  let startMeta = null;
  let invocationSummary = null;
  let stepCreditsSum = 0;
  let sawStepCredits = false;
  let finishReason = null;
  let sawDoneOrFinish = false;
  let streamError = null;
  let chunkIndex = 0;
  let lastPingAt = Date.now();

  let liveUnlocked = Boolean(allowLiveStream && !deferLiveUntilConfirmed);
  let liveIdx = 0;
  let liveOpenType = null;
  let liveOpenIdx = -1;
  let emittedAnyText = false;
  let liveThinkingEmitted = false;

  // Tool-aware live text streaming state (only active when liveUnlocked && toolAwareStream)
  let textStreamMode = toolAwareStream ? "detecting" : "streaming_text";
  let pendingText = "";
  let remainderForToolParse = "";

  const closeLiveBlk = () => {
    if (liveOpenType && emit) {
      emit(encodeSse("content_block_stop", { type: "content_block_stop", index: liveOpenIdx }));
      liveOpenType = null;
      liveOpenIdx = -1;
    }
  };

  const ensureLiveBlk = (type) => {
    if (liveOpenType === type) return;
    closeLiveBlk();
    liveOpenIdx = liveIdx++;
    liveOpenType = type;
    if (emit) {
      emit(
        encodeSse("content_block_start", {
          type: "content_block_start",
          index: liveOpenIdx,
          content_block:
            type === "thinking" ? { type: "thinking", thinking: "" } : { type: "text", text: "" },
        }),
      );
    }
  };

  const emitLiveTextChunk = (chunk) => {
    if (!chunk || !emit) return;
    ensureLiveBlk("text");
    emit(
      encodeSse("content_block_delta", {
        type: "content_block_delta",
        index: liveOpenIdx,
        delta: { type: "text_delta", text: chunk },
      }),
    );
    emittedAnyText = true;
  };

  const handleLiveTextDelta = (delta) => {
    if (!toolAwareStream) {
      emitLiveTextChunk(delta);
      return;
    }

    if (textStreamMode === "buffering_structured") {
      return;
    }
    if (textStreamMode === "buffering_tool_tail") {
      remainderForToolParse += delta;
      return;
    }

    pendingText += delta;
    if (textStreamMode === "detecting") {
      const trimmed = pendingText.trimStart();
      if (!trimmed) return;
      const lowerTrimmed = trimmed.toLowerCase();
      if (lowerTrimmed.startsWith("{") || lowerTrimmed.startsWith("<tool_call")) {
        textStreamMode = "buffering_structured";
        return;
      }
      // For fenced code blocks, only buffer if it could be a ```json or bare ```\n{ tool decision.
      // Normal code fences like ```rust / ```ts / ```bash stream live immediately!
      if (lowerTrimmed.startsWith("```")) {
        const nl = lowerTrimmed.indexOf("\n");
        if (nl === -1) {
          if (lowerTrimmed.length <= 8 && "```json".startsWith(lowerTrimmed)) {
            return;
          }
          // Non-json fence language header (e.g. ```python, ```rust, ```typescript) -> stream live!
          textStreamMode = "streaming_text";
        } else {
          const lang = lowerTrimmed.slice(3, nl).trim();
          const afterFence = lowerTrimmed.slice(nl + 1).trimStart();
          if (lang === "json") {
            textStreamMode = "buffering_structured";
            return;
          }
          if (!lang) {
            if (!afterFence) return;
            if (afterFence.startsWith("{")) {
              textStreamMode = "buffering_structured";
              return;
            }
          }
          textStreamMode = "streaming_text";
        }
      } else if ("<tool_call>".startsWith(lowerTrimmed) || "```".startsWith(lowerTrimmed)) {
        return;
      } else {
        textStreamMode = "streaming_text";
      }
    }

    if (textStreamMode === "streaming_text") {
      const lowerPending = pendingText.toLowerCase();
      const tagIdx = lowerPending.indexOf("<tool_call");
      if (tagIdx !== -1) {
        const before = pendingText.slice(0, tagIdx);
        if (before) emitLiveTextChunk(before);
        closeLiveBlk();
        remainderForToolParse = pendingText.slice(tagIdx);
        pendingText = "";
        textStreamMode = "buffering_tool_tail";
        return;
      }
      // Keep only a tiny trailing slice if a partial "<tool_call" could be starting at the end
      const tailStart = Math.max(0, pendingText.length - 10);
      const lastLt = pendingText.lastIndexOf("<");
      if (lastLt >= tailStart) {
        const maybeTag = lowerPending.slice(lastLt);
        if ("<tool_call".startsWith(maybeTag)) {
          const safePrefix = pendingText.slice(0, lastLt);
          if (safePrefix) emitLiveTextChunk(safePrefix);
          pendingText = pendingText.slice(lastLt);
          return;
        }
      }
      if (pendingText) {
        emitLiveTextChunk(pendingText);
        pendingText = "";
      }
    }
  };

  const processLine = (rawLine) => {
    const line = rawLine.replace(/\r$/, "");
    if (!line) return;
    if (line.startsWith(":")) {
      if (onPing && Date.now() - lastPingAt >= pingIntervalMs) {
        onPing();
        lastPingAt = Date.now();
      }
      return;
    }
    if (!line.startsWith("data:")) return;
    const dstr = line.slice(5).trim();
    if (!dstr) return;
    if (dstr === "[DONE]") {
      sawDoneOrFinish = true;
      return;
    }

    let ev;
    try {
      ev = JSON.parse(dstr);
    } catch {
      return;
    }
    chunkIndex += 1;

    const evType = String(ev?.type || "");
    if (evType === "start") {
      if (ev?.messageMetadata && typeof ev.messageMetadata === "object") {
        startMeta = ev.messageMetadata;
      }
    } else if (evType === "reasoning-delta" || evType === "reasoning") {
      const delta = typeof ev.delta === "string" ? ev.delta : typeof ev.text === "string" ? ev.text : "";
      if (delta) {
        if (allowLiveStream && deferLiveUntilConfirmed && !liveUnlocked) {
          liveUnlocked = true;
          // Flush any earlier text-delta buffered before reasoning arrived so zero prose is lost
          if (streamedText && emit) {
            handleLiveTextDelta(streamedText);
          }
        }
        streamedThinking += delta;
        if (liveUnlocked && includeThinking && emit) {
          ensureLiveBlk("thinking");
          liveThinkingEmitted = true;
          emit(
            encodeSse("content_block_delta", {
              type: "content_block_delta",
              index: liveOpenIdx,
              delta: { type: "thinking_delta", thinking: delta },
            }),
          );
        }
      }
    } else if (evType === "text-delta") {
      const delta = typeof ev.delta === "string" ? ev.delta : typeof ev.text === "string" ? ev.text : "";
      if (delta) {
        streamedText += delta;
        if (liveUnlocked && emit) {
          handleLiveTextDelta(delta);
        }
      }
    } else if (evType === "reasoning-end") {
      if (liveUnlocked && liveOpenType === "thinking") {
        closeLiveBlk();
      }
    } else if (evType === "text-end") {
      if (liveUnlocked && liveOpenType === "text" && !toolAwareStream) {
        closeLiveBlk();
      }
    } else if (evType === "data-credits") {
      const sc = ev?.data?.stepCredits;
      if (typeof sc === "number" && Number.isFinite(sc) && sc >= 0) {
        stepCreditsSum += sc;
        sawStepCredits = true;
      }
    } else if (evType === "data-invocation-summary") {
      if (ev?.data && typeof ev.data === "object") {
        invocationSummary = ev.data;
        if (typeof ev.data.finishReason === "string") {
          finishReason = ev.data.finishReason;
        }
      }
    } else if (evType === "finish") {
      sawDoneOrFinish = true;
      if (typeof ev?.finishReason === "string") {
        finishReason = ev.finishReason;
      }
    } else if (evType === "error") {
      const msg =
        ev?.errorText ||
        ev?.error?.message ||
        (typeof ev?.error === "string" ? ev.error : "") ||
        ev?.message ||
        "Pascal Web workflow stream error";
      streamError = { message: msg, code: ev?.code || ev?.error?.code || "" };
    }

    if (
      (!liveUnlocked || (toolAwareStream && textStreamMode !== "streaming_text")) &&
      onPing &&
      Date.now() - lastPingAt >= pingIntervalMs
    ) {
      onPing();
      lastPingAt = Date.now();
    }
  };

  const drainResponse = async (resp) => {
    const reader = resp.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          processLine(line);
        }
      }
      buf += decoder.decode();
      if (buf) {
        for (const trailing of buf.split("\n")) {
          processLine(trailing);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }
  };

  const workflowRunId = upstream.headers?.get?.("x-workflow-run-id") || "";
  let transportError = null;

  try {
    await drainResponse(upstream);
  } catch (err) {
    if (signal?.aborted) throw err;
    transportError = err;
    log?.("warn", "Pascal Web SSE stream interrupted mid-turn; will attempt durable workflow resume", {
      workflowRunId: workflowRunId || null,
      chunkIndex,
      error: err?.message || String(err),
    });
  }

  // Durable workflow stream resume loop:
  // Handles BOTH graceful premature stream EOFs AND mid-stream ECONNRESET / socket drops /
  // proxy hiccups by reconnecting to `/api/ai/scene/{workflowRunId}/stream?startIndex={chunkIndex}`
  // with exponential backoff (matching Pascal's own WorkflowChatTransport behavior).
  // Consecutive failures / no-progress resumes are capped at `maxResumeAttempts` (default 6),
  // while healthy long runs making chunk progress can reconnect up to `maxTotalResumes` (16).
  let totalResumes = 0;
  let consecutiveFailedResumes = 0;
  const maxTotalResumes = Math.max(maxResumeAttempts, 16);
  while (
    !sawDoneOrFinish &&
    !streamError &&
    workflowRunId &&
    !signal?.aborted &&
    consecutiveFailedResumes < maxResumeAttempts &&
    totalResumes < maxTotalResumes
  ) {
    totalResumes += 1;
    const prevChunkIndex = chunkIndex;
    const backoffExp = Math.min(4, Math.max(0, consecutiveFailedResumes));
    const backoffMs =
      transportError || consecutiveFailedResumes > 0
        ? Math.min(8000, Math.max(0, resumeBackoffMs) * 2 ** backoffExp)
        : 0;
    if (backoffMs > 0) {
      if (onPing) onPing();
      await sleep(backoffMs, signal);
    }

    try {
      log?.("info", "Resuming Pascal Web durable workflow stream", {
        workflowRunId,
        startIndex: chunkIndex,
        attempt: totalResumes,
        consecutiveFailures: consecutiveFailedResumes,
        hadTransportError: Boolean(transportError),
      });
      const resumeResp = await upstreamFetch(
        `${origin}/api/ai/scene/${encodeURIComponent(workflowRunId)}/stream?startIndex=${chunkIndex}`,
        {
          method: "GET",
          headers: makeWebHeaders(origin, cookieHeader, {
            Accept: "text/event-stream",
            Referer: `${origin}/editor/${encodeURIComponent(projectId)}`,
            "x-workflow-invocation-id": invocationId,
            "x-workflow-project-id": projectId,
            "x-workflow-thread-id": threadId,
          }),
          redirect: "manual",
          signal,
        },
      );
      const loc = String(resumeResp.headers?.get?.("location") || "");
      const isAuthRedirect =
        resumeResp.status === 401 ||
        (resumeResp.status >= 300 &&
          resumeResp.status < 400 &&
          /sign-in|signin=1|\/login|www\.pascal\.app/i.test(loc));
      if (isAuthRedirect) {
        await resumeResp.body?.cancel().catch(() => {});
        closeLiveBlk();
        const authErr = makeWebHttpError(
          401,
          "Pascal Web session expired while resuming stream. Refresh your browser Cookie.",
          "session_expired",
        );
        authErr.anthropicType = "authentication_error";
        authErr.liveIdx = liveIdx;
        authErr.isRetryableStreamError = false;
        throw authErr;
      }
      if (resumeResp.ok) {
        transportError = null;
        await drainResponse(resumeResp);
        if (chunkIndex > prevChunkIndex) {
          consecutiveFailedResumes = 0;
        } else {
          consecutiveFailedResumes += 1;
          if (!sawDoneOrFinish && consecutiveFailedResumes >= 3) {
            break;
          }
        }
      } else {
        await resumeResp.body?.cancel().catch(() => {});
        consecutiveFailedResumes += 1;
        const retryableStatus =
          resumeResp.status === 429 ||
          resumeResp.status === 500 ||
          resumeResp.status === 502 ||
          resumeResp.status === 503 ||
          resumeResp.status === 504;
        transportError = makeWebHttpError(
          resumeResp.status,
          `Workflow stream resume failed (HTTP ${resumeResp.status})`,
        );
        if (!retryableStatus) {
          break;
        }
      }
    } catch (resumeErr) {
      if (signal?.aborted || resumeErr?.httpStatus === 401) throw resumeErr;
      consecutiveFailedResumes += 1;
      transportError = resumeErr;
      log?.("warn", "Pascal Web workflow stream resume attempt failed", {
        workflowRunId,
        startIndex: chunkIndex,
        attempt: totalResumes,
        consecutiveFailures: consecutiveFailedResumes,
        error: resumeErr?.message || String(resumeErr),
      });
      if (!isRetryableTransientError(resumeErr)) {
        break;
      }
    }
  }

  if (streamError) {
    closeLiveBlk();
    const isQuota = /credit|quota|balance|upgrade|limit/i.test(streamError.message);
    const status = isQuota ? 402 : 502;
    const err = makeWebHttpError(status, `[Pascal Web] ${streamError.message}`, streamError.code);
    err.anthropicType = mapStatusToAnthropicErrorType(status, streamError.code);
    err.liveIdx = liveIdx;
    err.isRetryableStreamError = !isQuota && isRetryableTransientError(err);
    throw err;
  }

  // If the stream died with a transport error and never completed (no finish / no summary),
  // surface a retryable 502 so runToCompletion can cleanly retry when nothing was streamed yet.
  if (transportError && !sawDoneOrFinish && !invocationSummary) {
    closeLiveBlk();
    const msg = transportError?.message || "Pascal Web workflow stream disconnected";
    const err = makeWebHttpError(502, msg, transportError?.pascalCode || "stream_disconnected");
    err.anthropicType = "api_error";
    err.liveIdx = liveIdx;
    err.isRetryableStreamError = true;
    throw err;
  }

  if (!sawDoneOrFinish && !invocationSummary && !streamedText && !streamedThinking) {
    closeLiveBlk();
    const err = makeWebHttpError(502, "Pascal Web workflow stream closed before any output", "empty_stream");
    err.anthropicType = "api_error";
    err.liveIdx = liveIdx;
    err.isRetryableStreamError = true;
    throw err;
  }

  let liveTextComplete = false;
  let remainderToParse = null;

  if (liveUnlocked && emit) {
    if (!toolAwareStream) {
      if (!emittedAnyText && streamedText) {
        emitLiveTextChunk(streamedText);
      } else if (liveIdx === 0) {
        ensureLiveBlk("text");
      }
      closeLiveBlk();
      liveTextComplete = true;
    } else if (textStreamMode === "streaming_text") {
      if (pendingText) {
        emitLiveTextChunk(pendingText);
        pendingText = "";
      } else if (!emittedAnyText && liveIdx === 0) {
        ensureLiveBlk("text");
      }
      closeLiveBlk();
      liveTextComplete = true;
    } else if (textStreamMode === "buffering_tool_tail") {
      closeLiveBlk();
      remainderToParse = remainderForToolParse;
      liveTextComplete = false;
    } else {
      // "buffering_structured" or still "detecting" (short text / JSON / <tool_call>)
      closeLiveBlk();
      remainderToParse = streamedText;
      liveTextComplete = false;
    }
  }

  return {
    outputText: streamedText,
    reasoningText: streamedThinking,
    startMeta,
    invocationSummary,
    stepCreditsSum: sawStepCredits ? stepCreditsSum : null,
    finishReason,
    workflowRunId,
    streamedAlready: liveUnlocked && liveTextComplete,
    liveIdx,
    liveThinkingEmitted,
    remainderToParse,
  };
}

async function handleWebWorkflowTurn({
  origin,
  cookieHeader,
  headers,
  body,
  requestedModel,
  target,
  accountDefaults,
  settings,
  fallbackWorkDir,
  magpieSession,
  state,
  requestSignal,
  upstreamFetch,
}) {
  const cookieHash = sha256(cookieHeader);
  const allowedToolNames = new Set(
    (Array.isArray(body.tools) ? body.tools : []).map((t) => t?.name).filter(Boolean),
  );
  const hasTools = Boolean(settings.toolBridge) && allowedToolNames.size > 0;
  const isStream = Boolean(body.stream);
  const origMsgs = Array.isArray(body.messages) ? body.messages : [];
  const embeddedSystemText = origMsgs
    .filter((m) => m?.role === "system")
    .map((m) => extractTextFromContent(m.content))
    .filter(Boolean)
    .join("\n\n");
  const clientSystemText = [extractSystemText(body.system), embeddedSystemText].filter(Boolean).join("\n\n");
  const wsContext = extractWorkspaceContextLines(clientSystemText, fallbackWorkDir, origMsgs);

  const chatMsgs = origMsgs.filter((m) => m?.role !== "system");
  const toolMetaMap = buildToolMetaMap(chatMsgs);
  const latestUserGoal = extractLatestUserGoal(chatMsgs);
  const earliestUserGoal = extractEarliestUserGoal(chatMsgs);
  const toolsHash = sha256([...allowedToolNames].sort().join(","));
  const hasCodingIntent = hasTools && looksLikeWorkspaceCodingIntent(chatMsgs);

  const firstMsgFp = sha256(chatMsgs[0] ? extractStableMessageText(chatMsgs[0].content) : "empty");
  const compacted = isCompactedContinuation(chatMsgs);
  const sessionKey = magpieSession ? `${sha256(magpieSession)}:${firstMsgFp}` : firstMsgFp;
  // Keep 1 stable Pascal project per client conversation session (only split on /compact)
  const projectSessionKey = magpieSession
    ? compacted
      ? `sess:${sha256(magpieSession)}:compact:${firstMsgFp}`
      : `sess:${sha256(magpieSession)}`
    : `msg:${firstMsgFp}`;
  const conversationProjectName = buildConversationProjectName({
    prefix: settings.projectNamePrefix,
  });

  let projectInfo;
  try {
    projectInfo = await state.resolveOrCreateConversationProject({
      origin,
      cookieHeader,
      sessionKey: projectSessionKey,
      projectName: conversationProjectName,
      headers,
      accountDefaults,
      createNewPerConversation: Boolean(settings.projectPerConversation),
      signal: requestSignal,
      upstreamFetch,
    });
  } catch (err) {
    const status = err.httpStatus || 400;
    return anthropicErrorResponse(
      status,
      mapStatusToAnthropicErrorType(status, err.pascalCode),
      err.message,
      status === 403 ? { "x-magpie-sign-in": "kept" } : {},
    );
  }
  let projectId = projectInfo.projectId;
  let projectJustCreated = Boolean(projectInfo.created);

  const isPrivate = Boolean(settings.privateThreads);
  let threadKey = `${origin}|${cookieHash}|${projectId}|${target.modelKey}|${toolsHash}|${isPrivate ? "priv" : "std"}|${sessionKey}`;
  let fallbackThreadKey = `${origin}|${cookieHash}|${projectId}|${target.modelKey}|${toolsHash}|${isPrivate ? "priv" : "std"}|${firstMsgFp}`;

  const computePrefixHash = (count) => {
    const sample = chatMsgs
      .slice(0, count)
      .map((m) => `${m.role}:${sha256(extractStableMessageText(m.content))}`)
      .join("|");
    return sha256(sample);
  };

  const matchThread = (cand) =>
    Boolean(
      cand &&
        cand.projectId === projectId &&
        cand.threadId &&
        !isCompactedContinuation(chatMsgs) &&
        chatMsgs.length > cand.lastMsgCount &&
        chatMsgs[cand.prevUserCount]?.role === "assistant" &&
        computePrefixHash(cand.prevUserCount) === cand.prevUserHash,
    );

  let matchedThread = state.getCachedThread(threadKey);
  if (!matchThread(matchedThread) && fallbackThreadKey !== threadKey) {
    const fb = state.getCachedThread(fallbackThreadKey);
    matchedThread = matchThread(fb) ? fb : null;
  } else if (!matchThread(matchedThread)) {
    matchedThread = null;
  }

  let activeThreadId = matchedThread ? matchedThread.threadId : null;
  let activeSessionId = matchedThread?.sessionId || makePascalId("ai_session");
  let deltaStartIdx = matchedThread ? matchedThread.lastMsgCount : 0;
  let isNewThread = !matchedThread;
  let threadToolsInjected = Boolean(matchedThread?.toolsInjected);

  const controller = new AbortController();
  const taskTracker = {
    origin,
    cookieHeader,
    projectId,
    threadId: activeThreadId,
    invocationId: null,
    segmentId: null,
    cancelled: false,
    cancel() {
      if (this.cancelled) return;
      this.cancelled = true;
      if (this.threadId && this.invocationId) {
        void stopWorkflowRun(
          this.origin,
          this.cookieHeader,
          {
            projectId: this.projectId,
            threadId: this.threadId,
            invocationId: this.invocationId,
            segmentId: this.segmentId,
            reason: "user_stop",
          },
          state.log,
          upstreamFetch,
        );
      }
    },
  };
  state.inFlightTasks.add(taskTracker);

  const onAbort = () => {
    if (!controller.signal.aborted) {
      state.log("info", "Request aborted during Pascal Web workflow turn; stopping upstream", {
        projectId,
        threadId: taskTracker.threadId,
        invocationId: taskTracker.invocationId,
      });
      controller.abort();
      taskTracker.cancel();
    }
  };
  if (requestSignal) {
    if (requestSignal.aborted) {
      onAbort();
    } else {
      requestSignal.addEventListener("abort", onAbort, { once: true });
    }
  }

  let preOpened = null;
  let preOpenedConsumed = false;
  let releaseProjectLock = null;
  const cleanup = () => {
    // Never leave an orphaned upstream invocation running if the turn exited with an error
    if (taskTracker.invocationId) {
      taskTracker.cancel();
    }
    state.inFlightTasks.delete(taskTracker);
    requestSignal?.removeEventListener("abort", onAbort);
    if (preOpened?.upstream?.body && !preOpenedConsumed) {
      preOpenedConsumed = true;
      preOpened.upstream.body.cancel().catch(() => {});
    }
    if (releaseProjectLock) {
      const fn = releaseProjectLock;
      releaseProjectLock = null;
      fn();
    }
  };

  try {
    releaseProjectLock = await state.acquireProjectLock(origin, cookieHash, projectId, controller.signal);
  } catch {
    cleanup();
    return anthropicErrorResponse(499, "api_error", "Request cancelled.");
  }

  let cachedUploadedAttachments = null;

  async function launchOneTurn({
    threadId,
    startIdx,
    newThread,
    extraHint = "",
    includeAttachments = true,
    reuseUploadedAttachments = false,
    forceFreshThread = false,
    rawPassthrough = !hasTools || (!hasCodingIntent && !threadToolsInjected),
    injectToolCatalog = hasCodingIntent && (newThread || !threadToolsInjected),
    threadHasTools = threadToolsInjected,
  }) {
    let uploadedAttachments = [];
    if (reuseUploadedAttachments && Array.isArray(cachedUploadedAttachments) && cachedUploadedAttachments.length > 0) {
      uploadedAttachments = cachedUploadedAttachments;
    } else if (includeAttachments && target.vision) {
      const rawAtts = extractUploadableAttachments(chatMsgs.slice(startIdx));
      for (const att of rawAtts) {
        try {
          const uploaded = await uploadWebChatAttachment(
            origin,
            cookieHeader,
            projectId,
            att,
            controller.signal,
            upstreamFetch,
          );
          uploadedAttachments.push(uploaded);
        } catch (upErr) {
          if (upErr?.httpStatus === 401) throw upErr;
          state.log("warn", "Failed uploading attachment for Pascal Web chat; continuing without it", {
            filename: att.filename,
            error: upErr.message,
          });
        }
      }
      if (uploadedAttachments.length > 0) {
        cachedUploadedAttachments = uploadedAttachments;
      }
    }

    const buildAttemptText = (attemptIsNewThread, attemptStartIdx, attemptInjectTools) =>
      buildWebChatTurnText({
        body,
        chatMsgs,
        startIdx: attemptStartIdx,
        isNewThread: attemptIsNewThread,
        hasTools: !rawPassthrough && hasTools,
        wsContext,
        toolMetaMap,
        extraHint,
        rawPassthrough,
        injectToolCatalog: !rawPassthrough && attemptInjectTools,
        fullRecentToolTurns: settings.fullRecentToolTurns,
        maxToolResultChars: settings.maxToolResultChars,
        maxChars: settings.maxContextChars,
      });

    let usedToolsOnTurn = Boolean(
      !rawPassthrough && hasTools && (injectToolCatalog || (!newThread && threadHasTools)),
    );
    let nextThreadToolsInjected = newThread
      ? Boolean(!rawPassthrough && injectToolCatalog)
      : Boolean(threadHasTools || (!rawPassthrough && injectToolCatalog));

    const maxWorkflowAttempts = 3;
    const maxBusyRetries = 3;
    let finalThreadId = threadId;
    let invocationId = null;
    let segmentId = null;
    let upstream = null;

    for (let wfAttempt = 0; wfAttempt < maxWorkflowAttempts; wfAttempt++) {
      // If a transient error on wfAttempt > 0 forced a fresh thread, rebuild turnText from
      // startIdx=0 with full history & tool catalog instead of sending only a delta slice!
      const switchedToFreshThread = wfAttempt > 0 && !finalThreadId;
      const attemptNewThread = newThread || switchedToFreshThread;
      const attemptStartIdx = switchedToFreshThread ? 0 : startIdx;
      const attemptInjectTools = switchedToFreshThread
        ? !rawPassthrough && hasTools && hasCodingIntent
        : injectToolCatalog;
      const turnText = buildAttemptText(attemptNewThread, attemptStartIdx, attemptInjectTools);
      usedToolsOnTurn = Boolean(
        !rawPassthrough && hasTools && (attemptInjectTools || (!attemptNewThread && threadHasTools)),
      );
      nextThreadToolsInjected = attemptNewThread
        ? Boolean(!rawPassthrough && attemptInjectTools)
        : Boolean(threadHasTools || (!rawPassthrough && attemptInjectTools));

      let appended = null;
      for (let busyAttempt = 0; busyAttempt <= maxBusyRetries; busyAttempt++) {
        try {
          let resolvedThreadId = wfAttempt === 0 ? threadId : finalThreadId || null;
          const shouldStartNewThread =
            !resolvedThreadId &&
            !isPrivate &&
            settings.newThreadPerSession &&
            (!projectJustCreated || forceFreshThread || wfAttempt > 0);
          if (shouldStartNewThread) {
            try {
              const started = await state.startNewAiThread({
                origin,
                cookieHeader,
                projectId,
                signal: controller.signal,
                upstreamFetch,
              });
              resolvedThreadId = started.threadId;
            } catch (err) {
              if (err?.httpStatus === 401 || err?.pascalCode === "AI_BUSY" || controller.signal.aborted) {
                throw err;
              }
              state.log("warn", "startNewProjectAiThread failed; letting appendAiChatUserMessage allocate thread", {
                error: err.message,
              });
            }
          }

          appended = await state.appendAiChatUserMessage({
            origin,
            cookieHeader,
            projectId,
            text: turnText,
            uploadedAttachments,
            threadId: resolvedThreadId,
            sessionId: activeSessionId,
            isPrivate,
            continueThread: !attemptNewThread && wfAttempt === 0 && Boolean(resolvedThreadId),
            signal: controller.signal,
            upstreamFetch,
          });
          break;
        } catch (err) {
          if (err?.pascalCode === "AI_BUSY" && busyAttempt < maxBusyRetries && !controller.signal.aborted) {
            state.log("warn", "Pascal Web project reported AI_BUSY; attempting recovery and retry", {
              projectId,
              attempt: busyAttempt + 1,
              autoRecoverBusy: settings.autoRecoverBusy,
            });
            if (settings.autoRecoverBusy) {
              const rec = await state.clearBusyProjectInvocation({
                origin,
                cookieHeader,
                projectId,
                threadId,
                signal: controller.signal,
                upstreamFetch,
              });
              state.log("info", "Pascal Web AI_BUSY recovery inspection complete", {
                projectId,
                cleared: rec.cleared,
                threadId: rec.threadId || null,
                invocationId: rec.invocationId || null,
                reason: rec.reason || null,
              });
            }
            await sleep(settings.busyRetryMs, controller.signal);
            continue;
          }
          throw err;
        }
      }

      finalThreadId = appended.threadId;
      invocationId = appended.invocationId;
      segmentId = makePascalId("ai_workflow_segment");
      taskTracker.threadId = finalThreadId;
      taskTracker.invocationId = invocationId;
      taskTracker.segmentId = segmentId;

      try {
        upstream = await state.openWorkflowStream({
          origin,
          cookieHeader,
          projectId,
          threadId: finalThreadId,
          invocationId,
          segmentId,
          target,
          funding: settings.funding,
          signal: controller.signal,
          upstreamFetch,
        });
        break;
      } catch (err) {
        const isTransient = isRetryableTransientError(err);

        // Always stop the failed/dead invocation so it cannot leave the project locked
        void stopWorkflowRun(
          origin,
          cookieHeader,
          { projectId, threadId: finalThreadId, invocationId, segmentId, reason: "pre_launch_abort" },
          state.log,
          upstreamFetch,
        );
        taskTracker.invocationId = null;
        taskTracker.segmentId = null;

        if (isTransient && wfAttempt < maxWorkflowAttempts - 1 && !controller.signal.aborted) {
          state.log("warn", "Transient error opening Pascal Web workflow stream; minting fresh invocation to retry", {
            status: err.httpStatus || null,
            attempt: wfAttempt + 1,
            error: err.message,
          });
          // Allocate a fresh thread on next attempt so the failed invocation does not linger in thread state
          finalThreadId = null;
          await sleep(settings.transient5xxMs, controller.signal);
          continue;
        }
        throw err;
      }
    }

    return {
      upstream,
      threadId: finalThreadId,
      invocationId,
      segmentId,
      rawPassthrough: Boolean(rawPassthrough),
      usedToolsOnTurn,
      threadToolsInjected: nextThreadToolsInjected,
    };
  }

  const msgId = `msg_${randomHex(12)}`;
  const initialRawPassthrough = !hasTools || (!hasCodingIntent && !threadToolsInjected);

  state.log("info", "Launching Pascal Web workflow turn", {
    requestedModel,
    engine: target.engine,
    modelId: target.modelId,
    ...(target.effort ? { effort: target.effort } : {}),
    ...(target.architectEffort ? { architectEffort: target.architectEffort } : {}),
    projectId,
    ...(projectInfo.projectName ? { projectName: projectInfo.projectName } : {}),
    ...(projectJustCreated ? { projectCreated: true } : {}),
    stream: isStream,
    tools: allowedToolNames.size,
    codingIntent: hasCodingIntent,
    rawPassthrough: initialRawPassthrough,
    totalMsgs: chatMsgs.length,
    deltaMode: !isNewThread,
    privateThread: isPrivate,
  });

  // Pre-stream phase: append message and open /api/ai/scene/workflow BEFORE returning HTTP 200 SSE
  // so 401/402/403/429 errors return proper HTTP statuses for Magpie failover.
  try {
    try {
      preOpened = await launchOneTurn({
        threadId: activeThreadId,
        startIdx: deltaStartIdx,
        newThread: isNewThread,
      });
    } catch (firstErr) {
      const looksMissingProject =
        !projectInfo.isExplicitHeader &&
        !projectJustCreated &&
        !controller.signal.aborted &&
        (firstErr?.httpStatus === 404 ||
          firstErr?.httpStatus === 403 ||
          /project.*not found|not found|access denied|forbidden/i.test(firstErr?.message || ""));

      if (looksMissingProject) {
        // Cached project may have been deleted on editor.pascal.app (or via cleanup-projects);
        // evict stale cache, recreate/re-resolve a valid project, and retry seamlessly.
        state.log("warn", "Cached Pascal Web project appears deleted or inaccessible; recreating project and retrying", {
          oldProjectId: projectId,
          status: firstErr?.httpStatus || null,
          error: firstErr?.message || String(firstErr),
        });
        state.invalidateCachedProject(origin, cookieHash, projectId);
        if (releaseProjectLock) {
          const fn = releaseProjectLock;
          releaseProjectLock = null;
          fn();
        }
        const replacement = await state.resolveOrCreateConversationProject({
          origin,
          cookieHeader,
          sessionKey: projectSessionKey,
          projectName: buildConversationProjectName({ prefix: settings.projectNamePrefix }),
          headers,
          accountDefaults,
          createNewPerConversation: Boolean(settings.projectPerConversation),
          signal: controller.signal,
          upstreamFetch,
        });
        projectInfo = replacement;
        projectId = replacement.projectId;
        projectJustCreated = Boolean(replacement.created);
        taskTracker.projectId = projectId;
        taskTracker.threadId = null;
        threadKey = `${origin}|${cookieHash}|${projectId}|${target.modelKey}|${toolsHash}|${isPrivate ? "priv" : "std"}|${sessionKey}`;
        fallbackThreadKey = `${origin}|${cookieHash}|${projectId}|${target.modelKey}|${toolsHash}|${isPrivate ? "priv" : "std"}|${firstMsgFp}`;
        activeThreadId = null;
        deltaStartIdx = 0;
        isNewThread = true;
        threadToolsInjected = false;
        cachedUploadedAttachments = null;
        releaseProjectLock = await state.acquireProjectLock(origin, cookieHash, projectId, controller.signal);
        preOpened = await launchOneTurn({
          threadId: null,
          startIdx: 0,
          newThread: true,
        });
      } else if (
        // If a stale persisted thread caused a 404/400/409, drop cache and retry cleanly on a fresh thread
        !isNewThread &&
        (firstErr?.httpStatus === 404 || firstErr?.httpStatus === 400 || firstErr?.httpStatus === 409) &&
        !controller.signal.aborted
      ) {
        state.log("warn", "Cached Pascal Web thread rejected; retrying with fresh thread", {
          oldThreadId: activeThreadId,
          status: firstErr.httpStatus,
          error: firstErr.message,
        });
        state.deleteCachedThread(threadKey);
        if (fallbackThreadKey !== threadKey) state.deleteCachedThread(fallbackThreadKey);
        activeThreadId = null;
        deltaStartIdx = 0;
        isNewThread = true;
        preOpened = await launchOneTurn({
          threadId: null,
          startIdx: 0,
          newThread: true,
          reuseUploadedAttachments: true,
        });
      } else {
        throw firstErr;
      }
    }
    if (controller.signal.aborted) {
      cleanup();
      return anthropicErrorResponse(499, "api_error", "Request cancelled.");
    }
  } catch (err) {
    cleanup();
    if (controller.signal.aborted) {
      return anthropicErrorResponse(499, "api_error", "Request cancelled.");
    }
    const status = err.httpStatus || 502;
    const errType = err.anthropicType || mapStatusToAnthropicErrorType(status, err.pascalCode);
    state.log("warn", "Pascal Web workflow failed before stream start", { status, error: err.message });
    return anthropicErrorResponse(
      status,
      errType,
      err.message,
      status === 403 || status === 402 || status === 409 ? { "x-magpie-sign-in": "kept" } : {},
    );
  }

  async function runToCompletion({ allowLiveStream, emit, onPing }) {
    preOpenedConsumed = true;
    const deferLive =
      Boolean(allowLiveStream) &&
      Boolean(settings.strictModelRouting) &&
      target.modelId !== "gpt-6-luna" &&
      target.effort !== "off";

    // Real timer-based SSE heartbeat so Codex/Magpie never times out during long silent
    // thinking phases (60-180s), stream resume backoff, or automatic retries.
    let heartbeatTimer = null;
    if (onPing && settings.pingIntervalMs > 0) {
      heartbeatTimer = setInterval(() => {
        if (!controller.signal.aborted) {
          try {
            onPing();
          } catch {}
        }
      }, settings.pingIntervalMs);
      heartbeatTimer.unref?.();
    }

    try {
    let current = preOpened;
    let outcome = null;
    let retried = false;
    let transientStreamRetries = 0;
    const maxTransientStreamRetries = 2;

    const consumeWithTransientRetry = async ({
      turn,
      deferLiveFlag,
      allowLiveFlag = allowLiveStream,
      emitFn = emit,
      retryOpts,
    }) => {
      let activeTurn = turn;
      while (true) {
        try {
          const out = await consumeWorkflowSse({
            upstream: activeTurn.upstream,
            origin,
            cookieHeader,
            projectId,
            threadId: activeTurn.threadId,
            invocationId: activeTurn.invocationId,
            allowLiveStream: allowLiveFlag,
            deferLiveUntilConfirmed: deferLiveFlag,
            toolAwareStream: Boolean(activeTurn.usedToolsOnTurn),
            includeThinking: settings.includeThinking,
            emit: emitFn,
            onPing,
            pingIntervalMs: settings.pingIntervalMs,
            resumeBackoffMs: settings.resumeBackoffMs,
            signal: controller.signal,
            upstreamFetch,
            log: state.log,
          });
          return { turn: activeTurn, outcome: out };
        } catch (err) {
          // Stop any stuck upstream invocation so it never leaves the project locked (AI_BUSY)
          if (activeTurn?.threadId && activeTurn?.invocationId) {
            void stopWorkflowRun(
              origin,
              cookieHeader,
              {
                projectId,
                threadId: activeTurn.threadId,
                invocationId: activeTurn.invocationId,
                segmentId: activeTurn.segmentId,
                reason: "stream_error_abort",
              },
              state.log,
              upstreamFetch,
            );
          }
          taskTracker.invocationId = null;
          taskTracker.segmentId = null;

          const canTransparentRetry =
            !controller.signal.aborted &&
            (err?.liveIdx ?? 0) === 0 &&
            (err?.isRetryableStreamError || isRetryableTransientError(err)) &&
            transientStreamRetries < maxTransientStreamRetries;

          if (!canTransparentRetry) {
            throw err;
          }

          transientStreamRetries += 1;
          retried = true;
          state.log("warn", "Transient Pascal Web stream failure before output; retrying seamlessly on fresh thread", {
            retry: transientStreamRetries,
            maxRetries: maxTransientStreamRetries,
            model: target.modelKey,
            error: err?.message || String(err),
          });
          if (onPing) onPing();
          await sleep(settings.transient5xxMs, controller.signal);

          activeTurn = await launchOneTurn({
            threadId: null,
            startIdx: 0,
            newThread: true,
            includeAttachments: false,
            reuseUploadedAttachments: true,
            forceFreshThread: true,
            rawPassthrough: retryOpts.rawPassthrough,
            injectToolCatalog: retryOpts.injectToolCatalog,
            extraHint: retryOpts.extraHint || "",
          });
        }
      }
    };

    {
      const res = await consumeWithTransientRetry({
        turn: current,
        deferLiveFlag: deferLive,
        retryOpts: {
          rawPassthrough: !hasTools || !hasCodingIntent,
          injectToolCatalog: hasTools && hasCodingIntent,
        },
      });
      current = res.turn;
      outcome = res.outcome;
    }
    if (controller.signal.aborted) return null;

    let activeAllowedTools = current.usedToolsOnTurn ? allowedToolNames : null;
    let parsed = parseAgentOutput(outcome.outputText || "", activeAllowedTools);
    let stage1Escalated = false;
    let stage1Retries = 0;

    const recordSkippedOutcome = (out) => {
      const skippedUsage = extractWorkflowUsage(out.invocationSummary, out.stepCreditsSum, out.outputText);
      const skippedModel = out.invocationSummary?.model?.modelId || target.modelKey;
      if (skippedUsage.credits !== null || skippedUsage.inputTokens > 0) {
        state.ledger?.recordRun(cookieHash, {
          email: accountDefaults.email || "",
          userId: accountDefaults.userId || "",
          projectId,
          model: skippedModel,
          credits: skippedUsage.credits,
          inputTokens: skippedUsage.inputTokens,
          outputTokens: skippedUsage.outputTokens,
          cachedTokens: skippedUsage.cachedTokens,
          countRun: false,
        });
      }
    };

    // Layer 2 defense: Pascal's Stage-1 router (`community/editor/conversation/route` / gpt-6-luna)
    // is stochastic and may occasionally intercept even a 100% clean prompt (~0.003 cr, ~3-5s).
    // Retry up to 3 times on fresh threads while keeping live streaming deferred until Stage-2
    // confirms (or until the final fallback attempt), so a Stage-1 refusal never leaks to the client.
    // Skip pointless retries on trivial greetings like "hi" / "ciallo" / "你好".
    const trivialGreeting = !hasCodingIntent && isTrivialShortGreeting(latestUserGoal);
    const maxStage1Retries = 3;
    while (
      settings.strictModelRouting &&
      !trivialGreeting &&
      outcome.liveIdx === 0 &&
      stage1Retries < maxStage1Retries &&
      isStage1RouterHijack(outcome, target)
    ) {
      recordSkippedOutcome(outcome);
      stage1Retries += 1;
      // CRITICAL: NEVER drop the tool bridge (`rawPassthrough: true`) on a genuine coding session!
      // Stripping `<tool_call>` on retries causes the Stage-2 model to lose exec_command/apply_patch
      // and refuse with "no local filesystem/shell tools available".
      // Non-coding sessions stay 100% clean `rawPassthrough: true` on every retry.
      const useRawPassthrough = !hasTools || !hasCodingIntent;
      const nextInjectTools = !useRawPassthrough && hasTools && hasCodingIntent;
      const isFinalRetry = stage1Retries >= maxStage1Retries;

      state.log("warn", "Detected Pascal Stage-1 router hijack; retrying on fresh thread", {
        retry: stage1Retries,
        maxRetries: maxStage1Retries,
        requestedModel: target.modelId,
        actualModel: outcome.invocationSummary?.model?.modelId || null,
        promptKey: outcome.invocationSummary?.promptKey || null,
        effortRequested: outcome.startMeta?.effort?.requested || null,
        effortApplied: outcome.startMeta?.effort?.applied || null,
        inputTokens: outcome.invocationSummary?.totalUsage?.inputTokens ?? 0,
        rawPassthrough: useRawPassthrough,
      });
      retried = true;
      stage1Escalated = true;
      if (onPing) onPing();

      if (stage1Retries > 1 && settings.stage1RetryMs > 0) {
        await sleep(settings.stage1RetryMs, controller.signal);
      }

      const retryTurn = await launchOneTurn({
        threadId: null,
        startIdx: 0,
        newThread: true,
        includeAttachments: false,
        reuseUploadedAttachments: true,
        forceFreshThread: true,
        rawPassthrough: useRawPassthrough,
        injectToolCatalog: nextInjectTools,
        extraHint: "",
      });
      const res = await consumeWithTransientRetry({
        turn: retryTurn,
        deferLiveFlag: isFinalRetry ? false : deferLive,
        retryOpts: {
          rawPassthrough: useRawPassthrough,
          injectToolCatalog: nextInjectTools,
        },
      });
      current = res.turn;
      outcome = res.outcome;
      if (controller.signal.aborted) return null;
      activeAllowedTools = current.usedToolsOnTurn ? allowedToolNames : null;
      parsed = parseAgentOutput(outcome.outputText || "", activeAllowedTools);
    }

    if (
      outcome.liveIdx === 0 &&
      current.usedToolsOnTurn &&
      hasCodingIntent &&
      !parsed.hasToolUse &&
      parsed.parsedMode !== "final" &&
      (looksLikePascalSceneRefusal(outcome.outputText) || looksLikePascalCannedGreeting(outcome.outputText))
    ) {
      recordSkippedOutcome(outcome);
      state.log("warn", "Detected Pascal Web local-tool refusal; retrying once on same thread with tool-bridge reminder", {
        threadId: current.threadId,
        model: target.modelKey,
      });
      retried = true;
      if (onPing) onPing();

      const topTools = getTopClientToolNames(body.tools, 5).join(", ") || "exec_command, apply_patch, Read, Edit, Bash";
      const retryTurn = await launchOneTurn({
        threadId: current.threadId,
        startIdx: chatMsgs.length,
        newThread: false,
        includeAttachments: false,
        rawPassthrough: false,
        injectToolCatalog: false,
        threadHasTools: Boolean(current.threadToolsInjected),
        extraHint:
          `Reminder: the external local CLI executes any <tool_call>{"name":"ToolName","input":{...}}</tool_call> text block on the user's machine (available tools include: ${topTools}). Do NOT check Pascal cloud project files or refuse for lacking native local tools — emit <tool_call>...</tool_call> now.`,
      });
      const res = await consumeWithTransientRetry({
        turn: retryTurn,
        deferLiveFlag: false,
        allowLiveFlag: false,
        emitFn: null,
        retryOpts: {
          rawPassthrough: false,
          injectToolCatalog: true,
        },
      });
      current = res.turn;
      outcome = res.outcome;
      if (controller.signal.aborted) return null;
      activeAllowedTools = current.usedToolsOnTurn ? allowedToolNames : null;
      parsed = parseAgentOutput(outcome.outputText || "", activeAllowedTools);
    }

    taskTracker.invocationId = null;
    taskTracker.segmentId = null;

    const pollutedRefusal =
      isStage1RouterHijack(outcome, target) && looksLikePascalSceneRefusal(outcome.outputText);
    if (current.threadId && !pollutedRefusal) {
      const threadEntry = {
        threadId: current.threadId,
        projectId,
        sessionId: activeSessionId,
        isPrivate,
        lastMsgCount: chatMsgs.length + 1,
        prevUserCount: chatMsgs.length,
        prevUserHash: computePrefixHash(chatMsgs.length),
        toolsHash,
        toolsInjected: Boolean(current.threadToolsInjected),
      };
      state.setCachedThread(threadKey, threadEntry);
      if (fallbackThreadKey !== threadKey) {
        state.setCachedThread(fallbackThreadKey, threadEntry);
      }
    }

    const usageInfo = extractWorkflowUsage(
      outcome.invocationSummary,
      outcome.stepCreditsSum,
      outcome.outputText,
    );
    const actualModel = outcome.invocationSummary?.model?.modelId || null;
    const promptKey = outcome.invocationSummary?.promptKey || null;
    state.ledger?.recordRun(cookieHash, {
      email: accountDefaults.email || "",
      userId: accountDefaults.userId || "",
      projectId,
      model: actualModel || target.modelKey,
      credits: usageInfo.credits,
      inputTokens: usageInfo.inputTokens,
      outputTokens: usageInfo.outputTokens,
      cachedTokens: usageInfo.cachedTokens,
      countRun: true,
    });

    const finalBlocks = [];
    if (outcome.reasoningText && settings.includeThinking) {
      finalBlocks.push({ type: "thinking", thinking: outcome.reasoningText });
    }
    finalBlocks.push(...parsed.blocks);

    // Compute any remaining blocks that were NOT yet streamed live (e.g. tool_use parsed after live thinking/prose)
    let remainingBlocks = finalBlocks;
    let startBlockIndex = 0;
    let streamedAlready = Boolean(outcome.streamedAlready);
    if (streamedAlready) {
      remainingBlocks = [];
      startBlockIndex = outcome.liveIdx || 0;
    } else if (outcome.liveIdx > 0) {
      startBlockIndex = outcome.liveIdx;
      const tailParsed = parseAgentOutput(outcome.remainderToParse ?? outcome.outputText ?? "", activeAllowedTools);
      remainingBlocks = tailParsed.blocks;
      if (tailParsed.hasToolUse) {
        parsed = { ...parsed, hasToolUse: true };
      }
    }

    const stopReason = parsed.hasToolUse
      ? "tool_use"
      : outcome.finishReason === "length"
        ? "max_tokens"
        : "end_turn";

    state.log("info", "Pascal Web workflow turn completed", {
      threadId: current.threadId,
      invocationId: current.invocationId,
      model: target.modelKey,
      ...(actualModel ? { actualModel } : {}),
      ...(promptKey ? { promptKey } : {}),
      ...(outcome.startMeta?.effort ? { effort: outcome.startMeta.effort } : {}),
      credits: usageInfo.credits,
      inputTokens: usageInfo.inputTokens,
      outputTokens: usageInfo.outputTokens,
      cachedTokens: usageInfo.cachedTokens,
      stopReason,
      deltaMode: !isNewThread,
      liveStreamed: outcome.liveIdx > 0,
      ...(retried ? { retried: true } : {}),
      ...(transientStreamRetries > 0 ? { transientStreamRetries } : {}),
      ...(stage1Escalated ? { stage1Escalated: true, stage1Retries } : {}),
    });

    return {
      id: current.invocationId || msgId,
      finalBlocks,
      remainingBlocks,
      startBlockIndex,
      stopReason,
      anthropicUsage: usageInfo.anthropicUsage,
      streamedAlready,
    };
    } finally {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }
  }

  if (!isStream) {
    try {
      const done = await runToCompletion({ allowLiveStream: false, emit: null, onPing: null });
      if (!done || controller.signal.aborted) {
        return anthropicErrorResponse(499, "api_error", "Request cancelled.");
      }
      return new Response(
        JSON.stringify({
          id: done.id,
          type: "message",
          role: "assistant",
          model: requestedModel,
          content: done.finalBlocks,
          stop_reason: done.stopReason,
          stop_sequence: null,
          usage: done.anthropicUsage,
        }),
        {
          status: 200,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        },
      );
    } catch (err) {
      if (controller.signal.aborted) {
        return anthropicErrorResponse(499, "api_error", "Request cancelled.");
      }
      const status = err.httpStatus || 502;
      const errType = err.anthropicType || mapStatusToAnthropicErrorType(status, err.pascalCode);
      state.log("warn", "Pascal Web workflow turn failed", { status, error: err.message });
      return anthropicErrorResponse(
        status,
        errType,
        err.message,
        status === 403 || status === 402 || status === 409 ? { "x-magpie-sign-in": "kept" } : {},
      );
    } finally {
      cleanup();
    }
  }

  const stream = new ReadableStream({
    async start(streamCtrl) {
      let closed = false;
      let lastWriteAt = Date.now();
      const safeEnqueue = (chunk) => {
        if (closed || controller.signal.aborted) return;
        try {
          streamCtrl.enqueue(chunk);
          lastWriteAt = Date.now();
        } catch {
          closed = true;
        }
      };
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          streamCtrl.close();
        } catch {}
      };
      const safePing = () => {
        if (Date.now() - lastWriteAt >= Math.max(1, Math.floor(settings.pingIntervalMs * 0.8))) {
          safeEnqueue(encodeSse("ping", { type: "ping" }));
        }
      };

      try {
        safeEnqueue(
          encodeSse("message_start", {
            type: "message_start",
            message: {
              id: msgId,
              type: "message",
              role: "assistant",
              model: requestedModel,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          }),
        );

        const done = await runToCompletion({
          allowLiveStream: true,
          emit: safeEnqueue,
          onPing: safePing,
        });
        if (!done || controller.signal.aborted) {
          safeClose();
          return;
        }

        if (!done.streamedAlready && done.remainingBlocks.length > 0) {
          emitAnthropicBlocks(safeEnqueue, done.remainingBlocks, done.startBlockIndex || 0);
        }

        safeEnqueue(
          encodeSse("message_delta", {
            type: "message_delta",
            delta: { stop_reason: done.stopReason, stop_sequence: null },
            usage: done.anthropicUsage,
          }),
        );
        safeEnqueue(encodeSse("message_stop", { type: "message_stop" }));
        safeClose();
      } catch (err) {
        if (!controller.signal.aborted) {
          const status = err.httpStatus || 502;
          const errType = err.anthropicType || mapStatusToAnthropicErrorType(status, err.pascalCode);
          state.log("warn", "Pascal Web workflow failed during stream", { status, error: err.message });
          safeEnqueue(
            encodeSse("error", {
              type: "error",
              error: { type: errType, message: err.message },
            }),
          );
        }
        safeClose();
      } finally {
        cleanup();
      }
    },
    cancel() {
      onAbort();
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

export function createPascalWebFetch({
  getAuth,
  state,
  getSettings,
  upstreamFetch = globalThis.fetch,
}) {
  return async function pascalWebFetch(input, init = {}) {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    const pathname = url.pathname.replace(/\/+$/, "");
    const method = String(init?.method ?? (input instanceof Request ? input.method : "POST")).toUpperCase();
    const headers = readRequestHeaders(input, init);
    const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

    if (method !== "POST") {
      return anthropicErrorResponse(404, "not_found_error", `Unsupported method/route: ${method} ${pathname}`);
    }

    let body;
    try {
      body = await readRequestJson(input, init);
    } catch (err) {
      return anthropicErrorResponse(400, "invalid_request_error", `Invalid JSON body: ${err.message}`);
    }

    if (pathname.endsWith("/messages/count_tokens")) {
      return handleCountTokens(body);
    }

    if (!pathname.endsWith("/messages")) {
      return anthropicErrorResponse(404, "not_found_error", `Unsupported route: ${method} ${pathname}`);
    }

    const auth = await getAuth();
    const cookieHeader = normalizeCookieHeader(auth?.type === "api" ? auth.key : "");
    if (!cookieHeader) {
      return anthropicErrorResponse(
        401,
        "authentication_error",
        "Missing Pascal Web session Cookie. Sign in at https://editor.pascal.app/ and paste your Cookie.",
      );
    }

    const settings = getSettings(auth);
    const origin = settings.origin;
    const accountDefaults = {
      projectId: settings.projectId,
      organizationId: settings.organizationId,
      email: auth?.metadata?.email || "",
      userId: auth?.metadata?.userId || "",
    };
    const requestedModel = body.model || "claude-sonnet-5-6";

    if (isConnectivityProbe(body)) {
      return handleVerifyProbe({
        origin,
        cookieHeader,
        body,
        settings,
        state,
        signal: requestSignal,
        upstreamFetch,
      });
    }

    const housekeeping = detectInternalHousekeeping(body, settings.interceptHousekeeping);
    if (housekeeping) {
      state.log("info", "Handled internal housekeeping request locally", {
        kind: housekeeping.kind,
        model: requestedModel,
      });
      return syntheticAnthropicResponse(requestedModel, housekeeping.reply, Boolean(body.stream));
    }

    const effortHeader = safeDecodeHeader(headers.get("x-magpie-effort"));
    const magpieWorkDir = safeDecodeHeader(headers.get("x-magpie-work-dir"));
    const magpieSession = safeDecodeHeader(
      headers.get("x-magpie-session") || headers.get("x-pascal-web-session"),
    );

    const target = resolveTargetWorkflow(requestedModel, body, effortHeader);

    return handleWebWorkflowTurn({
      origin,
      cookieHeader,
      headers,
      body,
      requestedModel,
      target,
      accountDefaults,
      settings,
      fallbackWorkDir: magpieWorkDir,
      magpieSession,
      state,
      requestSignal,
      upstreamFetch,
    });
  };
}
