import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as entryMod from "./opencode.mjs";
import { PascalWebAuthPlugin, _internal } from "./index.mjs";

const __dir = dirname(fileURLToPath(import.meta.url));

function makeSseStream(chunks) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const item of chunks) {
        if (typeof item === "string") {
          controller.enqueue(encoder.encode(item));
        } else {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(item)}\n\n`));
        }
      }
      controller.close();
    },
  });
}

function makeRscResponse(obj, status = 200) {
  const body = `0:{"a":"$@1","q":"","i":false}\n1:${JSON.stringify(obj)}\n`;
  return new Response(body, {
    status,
    headers: { "content-type": "text/x-component; charset=utf-8" },
  });
}

async function parseAnthropicSse(response) {
  const text = await response.text();
  const events = [];
  for (const chunk of text.split("\n\n")) {
    const lines = chunk.split("\n").filter(Boolean);
    let event = null;
    let data = null;
    for (const line of lines) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      if (line.startsWith("data:")) {
        try {
          data = JSON.parse(line.slice(5).trim());
        } catch {
          data = line.slice(5).trim();
        }
      }
    }
    if (event || data !== null) events.push({ event, data });
  }
  return events;
}

function makeMockMagpie(optionMap = {}, cardActions = true) {
  return {
    cardActions,
    option(provider, key) {
      assert.equal(provider, "pascal-web");
      return optionMap[key] === true;
    },
  };
}

test("package.json and opencode.mjs satisfy Magpie / OpenCode 1.x plugin contract", async () => {
  const pkg = JSON.parse(readFileSync(join(__dir, "package.json"), "utf8"));
  assert.equal(pkg.name, "magpie-pascal-web");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.main, "./opencode.mjs");
  assert.match(pkg.magpie.icon, /^data:image\/svg\+xml;base64,/);
  assert.ok(readFileSync(join(__dir, "LICENSE"), "utf8").includes("MIT License"));

  // OpenCode 1.x requires entry module to export ONLY plugin functions
  const exportedEntries = Object.entries(entryMod);
  assert.ok(exportedEntries.length >= 1);
  for (const [key, val] of exportedEntries) {
    assert.equal(typeof val, "function", `opencode.mjs export ${key} must be a function`);
  }

  const hooks = await entryMod.PascalWebAuthPlugin({
    client: { app: { log: async () => {} } },
    magpie: makeMockMagpie({
      private_threads: false,
      new_thread_per_session: true,
      include_thinking: true,
      intercept_housekeeping: true,
      show_all_models: false,
    }),
  });

  const cfg = { provider: {} };
  await hooks.config(cfg);
  const p = cfg.provider["pascal-web"];
  assert.ok(p);
  assert.equal(p.npm, "@ai-sdk/anthropic");
  assert.equal(p.website, "https://editor.pascal.app/");
  assert.equal(Object.keys(p.models).length, _internal.PRIMARY_MODELS.length);
  assert.ok(p.models["claude-opus-5-6"]);
  assert.ok(p.models["claude-sonnet-5-6"]);
  assert.ok(p.models["gemini-helium"]);
  assert.ok(p.models["architect-pro"]);

  assert.equal(hooks.auth.provider, "pascal-web");
  assert.equal(typeof hooks.auth.loader, "function");
  assert.equal(typeof hooks.auth.usage, "function");
  assert.equal(typeof hooks.auth.action, "function");
  assert.equal(hooks.auth.methods.length, 2);
  assert.equal(hooks.auth.options.length, 9);

  const modelsOff = await hooks.provider.models(p, { auth: { type: "api", key: "tok123" } });
  assert.equal(Object.keys(modelsOff).length, _internal.PRIMARY_MODELS.length);
  assert.equal(modelsOff["claude-sonnet-5-6"].capabilities.input.image, true);
  assert.equal(modelsOff["claude-sonnet-5-6"].capabilities.input.pdf, true);

  const hooksAll = await PascalWebAuthPlugin({
    magpie: makeMockMagpie({ show_all_models: true }),
  });
  const modelsOn = await hooksAll.provider.models(p, { auth: { type: "api", key: "tok123" } });
  assert.equal(Object.keys(modelsOn).length, _internal.ALL_MODELS.length);
  assert.ok(modelsOn["deepseek-v4-1-flash"]);
  assert.equal(modelsOn["deepseek-v4-1-flash"].capabilities.input.image, false);
  assert.ok(modelsOn["glm-5-4"]);
  assert.ok(modelsOn["grok-4-7"]);

  const hdrOut = { headers: {} };
  await hooks["chat.headers"]({ model: { providerID: "pascal-web" }, sessionID: "sess-abc" }, hdrOut);
  assert.equal(hdrOut.headers["x-pascal-web-session"], "sess-abc");
});

test("cookie normalization, model/effort resolution, RSC parsing, and JS action scraping", () => {
  assert.equal(
    _internal.normalizeCookieHeader("bare_token.sig123"),
    "__Secure-better-auth.session_token=bare_token.sig123; better-auth.session_token=bare_token.sig123",
  );
  assert.equal(
    _internal.normalizeCookieHeader("Cookie: __Secure-better-auth.session_token=abc.def; foo=bar\n"),
    "__Secure-better-auth.session_token=abc.def; foo=bar",
  );
  assert.equal(_internal.normalizeCookieHeader("   "), "");

  // Model & effort resolution
  assert.deepEqual(_internal.resolveTargetWorkflow("pascal-web/claude-opus-5-6", {}, "max"), {
    engine: "model",
    modelId: "claude-opus-5-6",
    architectEffort: undefined,
    effort: "max",
    modelKey: "claude-opus-5-6",
    vision: true,
  });
  assert.deepEqual(_internal.resolveTargetWorkflow("pascal-web/claude-opus-5-6", {}, "persistent"), {
    engine: "model",
    modelId: "claude-opus-5-6",
    architectEffort: undefined,
    effort: "max",
    modelKey: "claude-opus-5-6",
    vision: true,
  });
  assert.deepEqual(_internal.resolveTargetWorkflow("gemini-4-neon", {}, "persistent"), {
    engine: "model",
    modelId: "gemini-4-neon",
    architectEffort: undefined,
    effort: "high",
    modelKey: "gemini-4-neon",
    vision: true,
  });
  assert.deepEqual(_internal.resolveTargetWorkflow("gemini-helium", {}, "xhigh"), {
    engine: "model",
    modelId: "gemini-helium",
    architectEffort: undefined,
    effort: "high",
    modelKey: "gemini-helium",
    vision: true,
  });
  assert.deepEqual(_internal.resolveTargetWorkflow("deepseek-v4-pro", {}, "high"), {
    engine: "model",
    modelId: "deepseek-v4-pro",
    architectEffort: undefined,
    effort: undefined,
    modelKey: "deepseek-v4-pro",
    vision: false,
  });
  assert.deepEqual(_internal.resolveTargetWorkflow("glm-5-3", {}, "medium"), {
    engine: "model",
    modelId: "glm-5-4",
    architectEffort: undefined,
    effort: "high",
    modelKey: "glm-5-4",
    vision: true,
  });
  assert.deepEqual(_internal.resolveTargetWorkflow("claude-haiku-4-5", { thinking: { type: "disabled" } }), {
    engine: "model",
    modelId: "gpt-6-luna",
    architectEffort: undefined,
    effort: "off",
    modelKey: "gpt-6-luna",
    vision: true,
  });
  assert.deepEqual(_internal.resolveTargetWorkflow("claude-opus-5-6-architect-pro", {}), {
    engine: "architect",
    modelId: "claude-opus-5-6",
    architectEffort: "pro",
    effort: undefined,
    modelKey: "architect-pro",
    vision: true,
  });

  // RSC parser
  const parsedRsc = _internal.parseRscActionResponse(
    '0:{"a":"$@1","q":"","i":false}\n1:{"success":true,"invocationId":"ai_invocation_1","threadId":"ai_thread_1"}\n',
  );
  assert.equal(parsedRsc.invocationId, "ai_invocation_1");
  assert.equal(parsedRsc.threadId, "ai_thread_1");

  // RSC parser with byte-length-prefixed T-frame (UTF-8 Chinese, newlines, NO newline before row 1!)
  const hugeChineseText =
    "<client_instructions>\n你好世界 🚀\n1:{\"fake\":true}\n$$HOME $1\n" + "测试内容\n".repeat(400);
  const tByteLenHex = Buffer.byteLength(hugeChineseText, "utf8").toString(16);
  const flightBuf = Buffer.concat([
    Buffer.from('0:{"a":"$@1","q":"","i":false}\n', "utf8"),
    Buffer.from(`2:T${tByteLenHex},`, "utf8"),
    Buffer.from(hugeChineseText, "utf8"),
    // NO newline between end of T-frame bytes and row 1!
    Buffer.from(
      '1:{"success":true,"invocationId":"ai_invocation_big","threadId":"ai_thread_big","message":{"id":"m1","parts":[{"type":"text","text":"$2"}]}}\n',
      "utf8",
    ),
  ]);
  const parsedFlight = _internal.parseRscActionResponse(flightBuf);
  assert.equal(parsedFlight.success, true);
  assert.equal(parsedFlight.invocationId, "ai_invocation_big");
  assert.equal(parsedFlight.threadId, "ai_thread_big");
  assert.equal(parsedFlight.message.parts[0].text, hugeChineseText);

  assert.throws(
    () =>
      _internal.parseRscActionResponse(
        '0:{"a":"$@1"}\n1:E{"digest":"12345","message":"Failed to find Server Action"}\n',
      ),
    /Failed to find Server Action/,
  );

  // Action hash & chunk extraction
  const jsSample =
    'eK=(0,ab.createServerReference)("1111111111111111111111111111111111111111",ab.callServer,void 0,ab.findSourceMapURL,"appendAiChatUserMessage"),eQ=(0,ab.createServerReference)("2222222222222222222222222222222222222222",ab.callServer,void 0,ab.findSourceMapURL,"startNewProjectAiThread")';
  const refs = _internal.extractServerReferencesFromJs(jsSample);
  assert.equal(refs.appendAiChatUserMessage, "1111111111111111111111111111111111111111");
  assert.equal(refs.startNewProjectAiThread, "2222222222222222222222222222222222222222");

  const htmlSample =
    '<script src="/_next/static/immutable/chunks/abc123.js?dpl=dpl_TestDeploy999"></script><script src="/_next/static/chunks/def456.js"></script>';
  const scraped = _internal.extractChunkUrlsAndDeployment(htmlSample);
  assert.equal(scraped.deploymentId, "dpl_TestDeploy999");
  assert.deepEqual(scraped.chunks, [
    "/_next/static/immutable/chunks/abc123.js?dpl=dpl_TestDeploy999",
    "/_next/static/chunks/def456.js",
  ]);
});

test("cookie login validation, connectivity probe, local housekeeping, usage card, and card actions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pascal-web-test-"));
  try {
    let sessionValid = true;
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes("/api/auth/get-session")) {
        if (!sessionValid) return Response.json(null);
        return Response.json({
          session: { id: "sess_1", userId: "user_1", expiresAt: "2027-01-30T00:00:00.000Z" },
          user: { id: "user_1", email: "alice@example.com", name: "Alice" },
        });
      }
      if (u.includes("/api/projects")) {
        return Response.json({
          nextCursor: null,
          projects: [{ id: "project_demo", projectId: "project_demo", name: "My Scratch" }],
        });
      }
      if (u.includes("/api/credits")) {
        return Response.json({ paid: 1920.5, total: 2070.5, canManageBilling: true, scope: { type: "user" } });
      }
      if (u.includes("/settings?view=usage") && init.method === "POST") {
        const actionId = init.headers?.["Next-Action"];
        if (actionId === _internal.DEFAULT_SERVER_ACTIONS.readMyWorkspaceUsage) {
          return makeRscResponse({
            plan: { tier: "pro" },
            credits: {
              plan: { left: 1920.5, total: 25000, resetsAt: "2027-01-01T00:00:00.000Z" },
              bought: { left: 150 },
            },
          });
        }
        if (actionId === _internal.DEFAULT_SERVER_ACTIONS.getMyCreditPools) {
          return makeRscResponse({
            personal: { dailyAllowance: 150, freeRemaining: 120 },
          });
        }
      }
      if (u.endsWith("/projects") && (!init.method || init.method === "GET")) {
        return new Response('<script src="/_next/static/immutable/chunks/projects_new.js?dpl=dpl_Fresh12345"></script>', {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (u.includes("projects_new.js")) {
        return new Response(
          '(0,b.createServerReference)("cccccccccccccccccccccccccccccccccccccccc",b.callServer,void 0,b.findSourceMapURL,"createProject")',
          { status: 200, headers: { "content-type": "application/javascript" } },
        );
      }
      if (u.endsWith("/editor/project_demo") && (!init.method || init.method === "GET")) {
        return new Response('<script src="/_next/static/immutable/chunks/editor_new.js?dpl=dpl_Fresh12345"></script>', {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (u.includes("editor_new.js")) {
        return new Response(
          '(0,ab.createServerReference)("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",ab.callServer,void 0,ab.findSourceMapURL,"appendAiChatUserMessage")',
          { status: 200, headers: { "content-type": "application/javascript" } },
        );
      }
      throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
    };

    const hooks = await PascalWebAuthPlugin(
      { directory: dir, magpie: makeMockMagpie({ intercept_housekeeping: true }, true) },
      { _fetch: mockFetch },
    );

    // 1. Authorize valid cookie
    const okLogin = await hooks.auth.methods[0].authorize({ cookie: "my_session_token_xyz" });
    assert.equal(okLogin.type, "success");
    assert.equal(okLogin.metadata.email, "alice@example.com");
    assert.equal(okLogin.metadata.userId, "user_1");
    assert.ok(okLogin.key.includes("__Secure-better-auth.session_token=my_session_token_xyz"));

    // 2. Connectivity probe & local housekeeping
    const loaded = await hooks.auth.loader(async () => ({
      type: "api",
      key: okLogin.key,
      metadata: okLogin.metadata,
    }));

    const probeRes = await loaded.fetch("https://editor.pascal.app/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "claude-sonnet-5-6",
        max_tokens: 1,
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(probeRes.status, 200);
    assert.equal((await probeRes.json()).content[0].text, "OK");

    const hkRes = await loaded.fetch("https://editor.pascal.app/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "claude-sonnet-5-6",
        stream: false,
        system: "Respond with <block>no</block> if allowed.",
        messages: [{ role: "user", content: "<transcript>git status</transcript>" }],
      }),
    });
    assert.equal(hkRes.status, 200);
    assert.equal((await hkRes.json()).content[0].text, "<block>no</block>");

    // 3. Usage card returns live plan, credits, free daily pool, and session expiry
    const usage = await hooks.auth.usage(async () => ({
      type: "api",
      key: okLogin.key,
      metadata: okLogin.metadata,
    }));
    assert.equal(usage.plan, "Pascal Pro");
    assert.equal(usage.user, "alice@example.com");
    assert.equal(usage.balance, "2,070.5 cr");
    assert.equal(usage.signIn, "renewed");
    assert.ok(usage.windows.some((w) => w.name === "Pascal Pro credits" && w.limit === 25000));
    assert.ok(usage.windows.some((w) => w.name === "Free daily credits" && w.limit === 150));
    assert.ok(usage.windows.some((w) => w.name === "Web session" && w.display.includes("2027-01-30")));

    // 4. Card actions: refresh-actions and reset-credits
    const refreshRes = await hooks.auth.action(
      async () => ({ type: "api", key: okLogin.key, metadata: okLogin.metadata }),
      null,
      { id: "refresh-actions" },
    );
    assert.match(refreshRes.message, /Refreshed/);

    const resetRes = await hooks.auth.action(
      async () => ({ type: "api", key: okLogin.key, metadata: okLogin.metadata }),
      null,
      { id: "reset-credits" },
    );
    assert.match(resetRes.message, /Reset local credit counter/);

    // 5. Expired session reports signIn: "expired" and fails authorize
    sessionValid = false;
    const expiredUsage = await hooks.auth.usage(async () => ({
      type: "api",
      key: okLogin.key,
      metadata: okLogin.metadata,
    }));
    assert.equal(expiredUsage.signIn, "expired");
    const badLogin = await hooks.auth.methods[0].authorize({ cookie: "expired_tok" });
    assert.equal(badLogin.type, "failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live streaming chat, multi-turn thread continuation, thinking deltas, and persistent ledger", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pascal-web-chat-"));
  try {
    let startThreadCalls = 0;
    const appendedBodies = [];
    const workflowPayloads = [];

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes("/api/projects")) {
        return Response.json({ projects: [{ id: "project_chat1", name: "Scratch" }] });
      }
      if (u.endsWith("/editor/project_chat1") && init.method === "POST") {
        const action = init.headers?.["Next-Action"];
        const args = JSON.parse(init.body);
        if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
          startThreadCalls += 1;
          return makeRscResponse({ success: true, threadId: "ai_thread_ABC", created: true });
        }
        if (action === _internal.DEFAULT_SERVER_ACTIONS.appendAiChatUserMessage) {
          appendedBodies.push(args);
          return makeRscResponse({
            success: true,
            invocationId: `ai_invocation_${appendedBodies.length}`,
            threadId: args[2]?.threadId || "ai_thread_ABC",
            isPrivate: false,
          });
        }
      }
      if (u.endsWith("/api/ai/scene/workflow")) {
        const payload = JSON.parse(init.body);
        workflowPayloads.push(payload);
        const turnNum = workflowPayloads.length;
        return new Response(
          makeSseStream([
            ": heartbeat\n\n",
            { type: "start", messageId: `ai_resp_${turnNum}` },
            { type: "reasoning-start", id: "r1" },
            { type: "reasoning-delta", id: "r1", delta: `Thinking turn ${turnNum}` },
            { type: "reasoning-end", id: "r1" },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: turnNum === 1 ? "Hello " : "Second " },
            { type: "text-delta", id: "t1", delta: turnNum === 1 ? "world!" : "reply!" },
            { type: "text-end", id: "t1" },
            {
              type: "data-invocation-summary",
              data: {
                credits: turnNum === 1 ? 0.25 : 0.15,
                finishReason: "stop",
                invocationId: payload.invocationId,
                threadId: payload.threadId,
                totalUsage: {
                  inputTokens: turnNum === 1 ? 1000 : 1400,
                  outputTokens: 50,
                  cacheReadTokens: turnNum === 1 ? 0 : 900,
                  cacheWriteTokens: turnNum === 1 ? 800 : 0,
                },
              },
            },
            { type: "finish", finishReason: "stop" },
            "data: [DONE]\n\n",
          ]),
          {
            status: 200,
            headers: {
              "content-type": "text/event-stream",
              "x-vercel-ai-ui-message-stream": "v1",
              "x-workflow-run-id": `wrun_${turnNum}`,
            },
          },
        );
      }
      throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
    };

    const hooks = await PascalWebAuthPlugin(
      {
        directory: dir,
        magpie: makeMockMagpie({
          new_thread_per_session: true,
          include_thinking: true,
          intercept_housekeeping: true,
        }),
      },
      { _fetch: mockFetch },
    );

    const authObj = { type: "api", key: "__Secure-better-auth.session_token=live_tok", metadata: {} };
    const loaded = await hooks.auth.loader(async () => authObj);

    // Turn 1 (streaming)
    const r1 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "conv-1", "x-magpie-effort": "high" },
      body: JSON.stringify({
        model: "claude-sonnet-5-6",
        stream: true,
        system: "Be concise.",
        messages: [{ role: "user", content: "Say hello" }],
      }),
    });
    assert.equal(r1.status, 200);
    const evs1 = await parseAnthropicSse(r1);
    const thinking1 = evs1
      .filter((e) => e.data?.delta?.type === "thinking_delta")
      .map((e) => e.data.delta.thinking)
      .join("");
    const text1 = evs1
      .filter((e) => e.data?.delta?.type === "text_delta")
      .map((e) => e.data.delta.text)
      .join("");
    assert.equal(thinking1, "Thinking turn 1");
    assert.equal(text1, "Hello world!");
    assert.equal(startThreadCalls, 1);
    assert.equal(appendedBodies[0][2].continueThread, false);
    assert.equal(appendedBodies[0][1].parts[0].text, "Say hello");
    assert.equal(workflowPayloads[0].engine, "model");
    assert.equal(workflowPayloads[0].modelId, "claude-sonnet-5-6");
    assert.equal(workflowPayloads[0].effort, "high");
    assert.deepEqual(workflowPayloads[0].hint.editor, {
      workspace: "edit",
      views: ["3D"],
      focusedView: "3D",
      panel: "Chat",
      mode: "select",
    });
    assert.equal(workflowPayloads[0].hint.selectionType, "level");
    assert.equal(workflowPayloads[0].hint.levelName, "Ground floor");

    const delta1 = evs1.find((e) => e.event === "message_delta");
    assert.equal(delta1.data.usage.cache_creation_input_tokens, 800);
    assert.equal(delta1.data.usage.input_tokens, 200);

    // Turn 2 on same session -> reuses ai_thread_ABC incrementally without startNewProjectAiThread!
    const r2 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "conv-1" },
      body: JSON.stringify({
        model: "claude-sonnet-5-6",
        stream: true,
        system: "Be concise.",
        messages: [
          { role: "user", content: "Say hello" },
          { role: "assistant", content: "Hello world!" },
          { role: "user", content: "Follow up question" },
        ],
      }),
    });
    assert.equal(r2.status, 200);
    const evs2 = await parseAnthropicSse(r2);
    const text2 = evs2
      .filter((e) => e.data?.delta?.type === "text_delta")
      .map((e) => e.data.delta.text)
      .join("");
    assert.equal(text2, "Second reply!");
    assert.equal(startThreadCalls, 1);
    assert.equal(appendedBodies[1][2].continueThread, true);
    assert.equal(appendedBodies[1][2].threadId, "ai_thread_ABC");
    // Turn 2 sends ONLY the new message verbatim
    assert.equal(appendedBodies[1][1].parts[0].text, "Follow up question");

    const delta2 = evs2.find((e) => e.event === "message_delta");
    assert.equal(delta2.data.usage.cache_read_input_tokens, 900);
    assert.equal(delta2.data.usage.input_tokens, 500);

    // Verify ledger persisted both credits (0.25 + 0.15 = 0.4) and thread entry
    const persisted = JSON.parse(readFileSync(join(dir, "pascal-web-ledger.json"), "utf8"));
    const acct = Object.values(persisted.accounts)[0];
    assert.ok(Math.abs(acct.totalCredits - 0.4) < 1e-6);
    assert.equal(acct.totalRuns, 2);
    assert.equal(Object.keys(persisted.threads).length >= 1, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tool-use JSON protocol with automatic 3D-scene refusal retry and Server Action stale-hash self-healing", async () => {
  let staleHit = false;
  let workflowCalls = 0;
  const FRESH_APPEND_HASH = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/api/projects")) {
      return Response.json({ projects: [{ id: "project_agent" }] });
    }
    if (u.endsWith("/editor/project_agent") && (!init.method || init.method === "GET")) {
      return new Response('<script src="/_next/static/immutable/chunks/fresh_chat.js?dpl=dpl_NewBuild77"></script>', {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    if (u.includes("fresh_chat.js")) {
      return new Response(
        `(0,ab.createServerReference)("${FRESH_APPEND_HASH}",ab.callServer,void 0,ab.findSourceMapURL,"appendAiChatUserMessage")`,
        { status: 200, headers: { "content-type": "application/javascript" } },
      );
    }
    if (u.endsWith("/editor/project_agent") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
        return makeRscResponse({ success: true, threadId: "ai_thread_agent1", created: true });
      }
      if (action === _internal.DEFAULT_SERVER_ACTIONS.appendAiChatUserMessage && !staleHit) {
        staleHit = true;
        return new Response("Failed to find Server Action", { status: 404 });
      }
      if (action === FRESH_APPEND_HASH) {
        assert.equal(init.headers?.["x-deployment-id"], "dpl_NewBuild77");
        return makeRscResponse({
          success: true,
          invocationId: `ai_inv_${workflowCalls + 1}`,
          threadId: "ai_thread_agent1",
          isPrivate: false,
        });
      }
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      workflowCalls += 1;
      const reply =
        workflowCalls === 1
          ? "Sorry, I am a 3D architectural scene editor and cannot access local files or run shell commands."
          : JSON.stringify({
              mode: "tools",
              note: "Reading package.json",
              calls: [{ name: "Read", input: { file_path: "package.json" } }],
            });
      return new Response(
        makeSseStream([
          { type: "text-delta", delta: reply },
          {
            type: "data-invocation-summary",
            data: { credits: 0.1, finishReason: "stop", totalUsage: { inputTokens: 500, outputTokens: 40 } },
          },
          { type: "finish", finishReason: "stop" },
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
  };

  const hooks = await PascalWebAuthPlugin(
    { magpie: makeMockMagpie({ new_thread_per_session: true, include_thinking: true, tool_bridge: true }) },
    { _fetch: mockFetch },
  );
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "tok_agent" }));

  const res = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: false,
      tools: [
        {
          name: "Read",
          description: "Read a file",
          input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
        },
      ],
      messages: [{ role: "user", content: "Inspect package.json" }],
    }),
  });

  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(staleHit, true);
  assert.equal(workflowCalls, 2);
  assert.equal(json.stop_reason, "tool_use");
  assert.equal(json.content[0].type, "text");
  assert.equal(json.content[0].text, "Reading package.json");
  assert.equal(json.content[1].type, "tool_use");
  assert.equal(json.content[1].name, "Read");
  assert.deepEqual(json.content[1].input, { file_path: "package.json" });
});

test("multimodal image upload, private threads, SSE stream resume, abort stop, and pre-stream 401/402 errors", async () => {
  let uploadedBytes = 0;
  let appendedParts = null;
  let appendOpts = null;
  let resumeCalled = false;
  let stopCalledWith = null;
  let mode = "upload_and_resume";

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/api/projects/project_mm/files/uploads") && init.method === "POST") {
      return Response.json({
        id: "file_1",
        signedUrl: "https://storage.example/upload/file_1",
        storageKey: "projects/project_mm/file_1.png",
      });
    }
    if (u === "https://storage.example/upload/file_1" && init.method === "PUT") {
      uploadedBytes = init.body.length;
      return new Response("", { status: 200 });
    }
    if (u.includes("/api/projects/project_mm/files/uploads") && init.method === "PUT") {
      return Response.json({ file: { url: "https://cdn.pascal.app/file_1.png" } });
    }
    if (u.endsWith("/editor/project_mm") && init.method === "POST") {
      const args = JSON.parse(init.body);
      appendedParts = args[1].parts;
      appendOpts = args[2];
      return makeRscResponse({
        success: true,
        invocationId: "ai_inv_mm",
        threadId: "ai_thread_priv1",
        isPrivate: true,
      });
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      if (mode === "expired_401") {
        return new Response("", { status: 307, headers: { location: "/sign-in" } });
      }
      if (mode === "quota_402") {
        return Response.json({ error: { code: "out_of_credits", message: "Out of credits" } }, { status: 402 });
      }
      if (mode === "abort") {
        return new Response(
          new ReadableStream({
            start(controller) {
              const enc = new TextEncoder();
              controller.enqueue(enc.encode('data: {"type":"text-delta","delta":"partial"}\n\n'));
              // Keep open until aborted
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream", "x-workflow-run-id": "wrun_abort" } },
        );
      }
      // Drop stream after first delta without finish -> triggers reconnect!
      return new Response(
        makeSseStream([{ type: "text-delta", delta: "Part 1 " }]),
        {
          status: 200,
          headers: { "content-type": "text/event-stream", "x-workflow-run-id": "wrun_resume1" },
        },
      );
    }
    if (u.includes("/api/ai/scene/wrun_resume1/stream?startIndex=1")) {
      resumeCalled = true;
      assert.equal(init.headers?.["x-workflow-invocation-id"], "ai_inv_mm");
      return new Response(
        makeSseStream([
          { type: "text-delta", delta: "Part 2!" },
          { type: "data-credits", data: { stepCredits: 0.05 } },
          { type: "finish", finishReason: "stop" },
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    if (u.endsWith("/api/ai/scene/workflow/stop")) {
      stopCalledWith = JSON.parse(init.body);
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
  };

  const hooks = await PascalWebAuthPlugin(
    { magpie: makeMockMagpie({ private_threads: true, new_thread_per_session: true }) },
    { _fetch: mockFetch, projectId: "project_mm" },
  );
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "tok_mm" }));

  // 1. Image attachment upload + private thread + SSE stream resume
  const pngB64 = Buffer.from([137, 80, 78, 71]).toString("base64");
  const r1 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "gemini-helium",
      stream: false,
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: pngB64 } },
            { type: "text", text: "What is in this image?" },
          ],
        },
      ],
    }),
  });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.content[0].text, "Part 1 Part 2!");
  assert.equal(uploadedBytes, 4);
  assert.equal(resumeCalled, true);
  assert.ok(appendOpts.privateRequestId?.startsWith("ai_private_req_"));
  assert.equal(appendedParts[0].type, "data-project-attachments");
  assert.equal(appendedParts[1].type, "file");
  assert.equal(appendedParts[1].url, "https://cdn.pascal.app/file_1.png");

  // 2. Pre-stream 401 redirect marks sign-in expired
  mode = "expired_401";
  const r401 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({ model: "gemini-helium", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(r401.status, 401);
  assert.equal(r401.headers.get("x-magpie-sign-in"), "expired");

  // 3. Pre-stream 402 out of credits keeps sign-in
  mode = "quota_402";
  const r402 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({ model: "gemini-helium", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(r402.status, 402);
  assert.equal(r402.headers.get("x-magpie-sign-in"), "kept");

  // 4. Client abort triggers POST /api/ai/scene/workflow/stop
  mode = "abort";
  const ac = new AbortController();
  const rAbort = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    signal: ac.signal,
    body: JSON.stringify({ model: "gemini-helium", stream: true, messages: [{ role: "user", content: "abort me" }] }),
  });
  assert.equal(rAbort.status, 200);
  const reader = rAbort.body.getReader();
  await reader.read();
  ac.abort();
  await reader.cancel().catch(() => {});
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(stopCalledWith);
  assert.equal(stopCalledWith.projectId, "project_mm");
  assert.equal(stopCalledWith.threadId, "ai_thread_priv1");
  assert.equal(stopCalledWith.invocationId, "ai_inv_mm");
  assert.equal(stopCalledWith.reason, "user_stop");
});

test("AI_BUSY auto-recovery, stop-active card action, and per-project request serialization", async () => {
  let busy = true;
  let stopPayload = null;
  let activeConcurrent = 0;
  let maxConcurrent = 0;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/editor/project_busy") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
        if (busy) {
          return makeRscResponse({
            success: false,
            code: "AI_BUSY",
            error: "Pascal is already responding to piye han.",
          });
        }
        return makeRscResponse({ success: true, threadId: "ai_thread_recovered", created: true });
      }
      if (action === _internal.DEFAULT_SERVER_ACTIONS.loadProjectAiThreadHistory) {
        return makeRscResponse({
          success: true,
          threadId: "ai_thread_stuck",
          activeInvocation: {
            id: "ai_invocation_stuck",
            workflowSegmentId: "ai_workflow_segment_stuck",
          },
          messages: [],
        });
      }
      if (action === _internal.DEFAULT_SERVER_ACTIONS.appendAiChatUserMessage) {
        const args = JSON.parse(init.body);
        const promptText = args[1].parts[0].text;
        const hexLen = Buffer.byteLength(promptText, "utf8").toString(16);
        const bodyBuf = Buffer.concat([
          Buffer.from('0:{"a":"$@1","q":"","i":false}\n', "utf8"),
          Buffer.from(`2:T${hexLen},`, "utf8"),
          Buffer.from(promptText, "utf8"),
          Buffer.from(
            `1:${JSON.stringify({
              success: true,
              invocationId: "ai_inv_ok",
              threadId: args[2]?.threadId || "ai_thread_recovered",
              message: { id: "m_ok", parts: [{ type: "text", text: "$2" }] },
              isPrivate: false,
            })}\n`,
            "utf8",
          ),
        ]);
        return new Response(bodyBuf, {
          status: 200,
          headers: { "content-type": "text/x-component; charset=utf-8" },
        });
      }
    }
    if (u.endsWith("/api/ai/scene/workflow/stop")) {
      stopPayload = JSON.parse(init.body);
      busy = false;
      return Response.json({ ok: true });
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      activeConcurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
      await new Promise((r) => setTimeout(r, 25));
      activeConcurrent -= 1;
      return new Response(
        makeSseStream([
          { type: "text-delta", delta: "Recovered OK" },
          {
            type: "data-invocation-summary",
            data: { credits: 0.01, finishReason: "stop", totalUsage: { inputTokens: 200, outputTokens: 10 } },
          },
          { type: "finish", finishReason: "stop" },
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
  };

  const hooks = await PascalWebAuthPlugin(
    {
      magpie: makeMockMagpie({
        new_thread_per_session: true,
        auto_recover_busy: true,
      }),
    },
    { _fetch: mockFetch, projectId: "project_busy", busyRetryMs: 5 },
  );

  const authObj = { type: "api", key: "tok_busy" };
  const loaded = await hooks.auth.loader(async () => authObj);

  // Fire two requests simultaneously on the same project:
  // 1) First encounters AI_BUSY -> inspects history -> stops stuck invocation -> retries and succeeds (with T-frame response!)
  // 2) Second queues cleanly behind first via per-project lock so maxConcurrent === 1
  const [resA, resB] = await Promise.all([
    loaded.fetch("https://editor.pascal.app/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "claude-opus-5-6",
        stream: false,
        messages: [{ role: "user", content: "测试中文超长提示词\n".repeat(150) }],
      }),
    }),
    loaded.fetch("https://editor.pascal.app/v1/messages", {
      method: "POST",
      body: JSON.stringify({
        model: "claude-opus-5-6",
        stream: false,
        messages: [{ role: "user", content: "Second queued request" }],
      }),
    }),
  ]);

  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  assert.equal((await resA.json()).content[0].text, "Recovered OK");
  assert.equal((await resB.json()).content[0].text, "Recovered OK");
  assert.equal(maxConcurrent, 1);
  assert.equal(stopPayload.projectId, "project_busy");
  assert.equal(stopPayload.threadId, "ai_thread_stuck");
  assert.equal(stopPayload.invocationId, "ai_invocation_stuck");

  // Also test explicit stop-active card action
  const actionRes = await hooks.auth.action(async () => authObj, null, { id: "stop-active" });
  assert.match(actionRes.message, /Cleared active invocation/);
});

test("project_per_conversation creates a dedicated private Pascal project per new conversation and reuses it across turns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pascal-web-per-conv-"));
  try {
    const createdProjects = [];
    const startThreadCalledFor = [];
    const appendCalledFor = [];
    let staleCreateHit = false;
    const FRESH_CREATE_HASH = "dddddddddddddddddddddddddddddddddddddddd";

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith("/projects") && (!init.method || init.method === "GET")) {
        return new Response('<script src="/_next/static/immutable/chunks/proj_fresh.js?dpl=dpl_Proj99"></script>', {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (u.includes("proj_fresh.js")) {
        return new Response(
          `(0,b.createServerReference)("${FRESH_CREATE_HASH}",b.callServer,void 0,b.findSourceMapURL,"createProject")`,
          { status: 200, headers: { "content-type": "application/javascript" } },
        );
      }
      if (u.endsWith("/projects") && init.method === "POST") {
        const action = init.headers?.["Next-Action"];
        if (action === _internal.DEFAULT_SERVER_ACTIONS.createProject && !staleCreateHit) {
          staleCreateHit = true;
          return new Response("Failed to find Server Action", { status: 404 });
        }
        assert.equal(action, FRESH_CREATE_HASH);
        const [arg] = JSON.parse(init.body);
        assert.equal(arg.isPrivate, true);
        assert.equal(arg.sceneGraph.rootNodeIds.length, 1);
        const siteId = arg.sceneGraph.rootNodeIds[0];
        assert.match(siteId, /^site_[a-z0-9]{16}$/);
        const bId = arg.sceneGraph.nodes[siteId].children[0];
        assert.match(bId, /^building_[a-z0-9]{16}$/);
        const lId = arg.sceneGraph.nodes[bId].children[0];
        assert.match(lId, /^level_[a-z0-9]{16}$/);
        assert.equal(arg.sceneGraph.nodes[lId].height, 2.5);

        const newId = `project_conv_${createdProjects.length + 1}`;
        createdProjects.push({ id: newId, name: arg.name });
        return makeRscResponse({ success: true, data: { id: newId, name: arg.name } });
      }
      if (u.includes("/editor/") && init.method === "POST") {
        const pid = u.split("/editor/")[1];
        const action = init.headers?.["Next-Action"];
        if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
          startThreadCalledFor.push(pid);
          return makeRscResponse({ success: true, threadId: `ai_thread_${pid}`, created: true });
        }
        if (action === _internal.DEFAULT_SERVER_ACTIONS.appendAiChatUserMessage) {
          const args = JSON.parse(init.body);
          appendCalledFor.push({ pid, opts: args[2], text: args[1].parts[0].text });
          return makeRscResponse({
            success: true,
            invocationId: `ai_inv_${appendCalledFor.length}`,
            threadId: args[2]?.threadId || `ai_thread_${pid}`,
            isPrivate: false,
          });
        }
      }
      if (u.endsWith("/api/ai/scene/workflow")) {
        const payload = JSON.parse(init.body);
        return new Response(
          makeSseStream([
            { type: "text-delta", delta: `Reply from ${payload.projectId}` },
            {
              type: "data-invocation-summary",
              data: { credits: 0.02, finishReason: "stop", totalUsage: { inputTokens: 100, outputTokens: 10 } },
            },
            { type: "finish", finishReason: "stop" },
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
    };

    const hooks = await PascalWebAuthPlugin(
      {
        directory: dir,
        magpie: makeMockMagpie({
          project_per_conversation: true,
          new_thread_per_session: true,
        }),
      },
      { _fetch: mockFetch },
    );
    const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "tok_per_conv" }));

    // 1. Conversation A Turn 1 -> creates project_conv_1 (with stale-hash self-healing!)
    const a1 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "sess-A", "x-magpie-work-dir": "D:\\Desktop\\my-repo" },
      body: JSON.stringify({
        model: "claude-opus-5-6",
        stream: false,
        messages: [{ role: "user", content: "Fix auth token refresh" }],
      }),
    });
    assert.equal(a1.status, 200);
    assert.equal((await a1.json()).content[0].text, "Reply from project_conv_1");
    assert.equal(staleCreateHit, true);
    assert.equal(createdProjects.length, 1);
    assert.match(createdProjects[0].name, /^\d{4}-\d{2}-\d{2}-\d{6}-[a-z0-9]{6}$/);
    // Brand-new project skips redundant startNewProjectAiThread
    assert.equal(startThreadCalledFor.length, 0);

    // 2. Conversation A Turn 2 -> reuses project_conv_1 & continues thread incrementally
    const a2 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "sess-A", "x-magpie-work-dir": "D:\\Desktop\\my-repo" },
      body: JSON.stringify({
        model: "claude-opus-5-6",
        stream: false,
        messages: [
          { role: "user", content: "Fix auth token refresh" },
          { role: "assistant", content: "Reply from project_conv_1" },
          { role: "user", content: "Now add unit tests" },
        ],
      }),
    });
    assert.equal(a2.status, 200);
    assert.equal((await a2.json()).content[0].text, "Reply from project_conv_1");
    assert.equal(createdProjects.length, 1);
    assert.equal(appendCalledFor[1].pid, "project_conv_1");
    assert.equal(appendCalledFor[1].opts.continueThread, true);
    assert.ok(appendCalledFor[1].text.startsWith("Now add unit tests"));

    // 3. Conversation B (new session) -> creates project_conv_2
    const b1 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
      method: "POST",
      headers: { "x-magpie-session": "sess-B" },
      body: JSON.stringify({
        model: "gemini-helium",
        stream: false,
        messages: [{ role: "user", content: "Explain React Flight" }],
      }),
    });
    assert.equal(b1.status, 200);
    assert.equal((await b1.json()).content[0].text, "Reply from project_conv_2");
    assert.equal(createdProjects.length, 2);
    assert.match(createdProjects[1].name, /^\d{4}-\d{2}-\d{2}-\d{6}-[a-z0-9]{6}$/);
    assert.notEqual(createdProjects[0].name, createdProjects[1].name);

    // 4. Verify sessionProjects persisted to ledger file
    const persisted = JSON.parse(readFileSync(join(dir, "pascal-web-ledger.json"), "utf8"));
    assert.equal(Object.keys(persisted.sessionProjects).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("intercepts real Codex suggested-next-message prompt locally and escalates Stage-1 gpt-6-luna hijack to selected model", async () => {
  let workflowCalls = 0;
  let createProjectCalls = 0;
  const appendedTexts = [];

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/projects") && init.method === "POST") {
      createProjectCalls += 1;
      return makeRscResponse({ success: true, data: { id: `project_esc_${createProjectCalls}` } });
    }
    if (u.includes("/editor/") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
        return makeRscResponse({ success: true, threadId: `ai_thread_fresh_${workflowCalls + 1}`, created: true });
      }
      const args = JSON.parse(init.body);
      appendedTexts.push(args[1].parts[0].text);
      return makeRscResponse({
        success: true,
        invocationId: `ai_inv_esc_${workflowCalls + 1}`,
        threadId: args[2]?.threadId || "ai_thread_esc",
        isPrivate: false,
      });
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      workflowCalls += 1;
      if (workflowCalls === 1) {
        // Simulated Pascal Stage-1 router hijack (even with start echoing effort.applied="max"!)
        return new Response(
          makeSseStream([
            {
              type: "start",
              messageId: "ai_resp_stage1",
              messageMetadata: {
                architect: { engine: "model", modelId: "claude-opus-5-6" },
                effort: { requested: "max", applied: "max" },
              },
            },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "I can't provide 302 integers in this response." },
            { type: "text-end", id: "t1" },
            {
              type: "data-invocation-summary",
              data: {
                credits: 0.01135,
                finishReason: "stop",
                model: { provider: "bedrock", modelId: "claude-opus-5-6" },
                promptKey: "community/editor/conversation/route",
                totalUsage: { inputTokens: 1712, outputTokens: 26, cacheWriteTokens: 1712 },
              },
            },
            { type: "finish", finishReason: "stop" },
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      // Escalated attempt runs real Claude Opus 5.6 with clean raw prompt
      return new Response(
        makeSseStream([
          {
            type: "start",
            messageId: "ai_resp_stage2",
            messageMetadata: {
              architect: { engine: "model", modelId: "claude-opus-5-6" },
              effort: { requested: "max", applied: "max" },
            },
          },
          { type: "reasoning-delta", delta: "Generating 302 integers as Claude Opus 5.6" },
          { type: "text-delta", delta: "217, 43, 308, 19, 122" },
          {
            type: "data-invocation-summary",
            data: {
              credits: 14.0,
              finishReason: "stop",
              model: { provider: "bedrock", modelId: "claude-opus-5-6" },
              promptKey: "community/editor/scene/route",
              totalUsage: { inputTokens: 39000, outputTokens: 120, cacheWriteTokens: 37000 },
            },
          },
          { type: "finish", finishReason: "stop" },
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
  };

  const hooks = await PascalWebAuthPlugin(
    {
      magpie: makeMockMagpie({
        project_per_conversation: true,
        new_thread_per_session: true,
        intercept_housekeeping: true,
        strict_model_routing: true,
        tool_bridge: true,
        include_thinking: true,
      }),
    },
    { _fetch: mockFetch },
  );
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "tok_esc" }));

  // 1. Exact Codex app-generated next-message suggestion request -> intercepted locally (0 projects, 0 upstream calls!)
  const predRes = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    headers: { "x-magpie-session": "old-bg-session" },
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: true,
      messages: [
        { role: "user", content: "ciallo" },
        { role: "assistant", content: "Ciallo!" },
        {
          role: "user",
          content:
            'This is an app-generated request for a suggested next user message. The user did not write this message. Your suggestion will appear in the user\'s empty message composer. Predict the single message this user is most likely to type next from the visible conversation.\n\nReturn only JSON matching this schema: {"type":"object","properties":{"suggestion":{"type":["string","null"]}},"required":["suggestion"],"additionalProperties":false}.',
        },
      ],
    }),
  });
  assert.equal(predRes.status, 200);
  const predSse = await parseAnthropicSse(predRes);
  const predText = predSse
    .filter((e) => e.data?.delta?.type === "text_delta")
    .map((e) => e.data.delta.text)
    .join("");
  assert.equal(predText, '{"suggestion":null}');
  assert.equal(createProjectCalls, 0);
  assert.equal(workflowCalls, 0);

  // 2. Real Codex turn with 20 tools + <environment_context>: Stage-1 refusal is held & retried with 100% raw user text!
  const chatRes = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    headers: { "x-magpie-session": "real-chat-1", "x-magpie-effort": "max" },
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: true,
      tools: [{ name: "exec_command", description: "Run shell", input_schema: { type: "object" } }],
      messages: [
        {
          role: "user",
          content:
            "<environment_context><cwd>D:\\Desktop\\speed</cwd></environment_context>\n\nGive 302 integers from 1 to 355.",
        },
      ],
    }),
  });
  assert.equal(chatRes.status, 200);
  const chatSse = await parseAnthropicSse(chatRes);
  const finalText = chatSse
    .filter((e) => e.data?.delta?.type === "text_delta")
    .map((e) => e.data.delta.text)
    .join("");
  assert.equal(createProjectCalls, 1);
  assert.equal(workflowCalls, 2);
  assert.equal(finalText, "217, 43, 308, 19, 122");
  // Attempt 1 already stripped <environment_context> & skipped tool appendix on pure non-coding prompt;
  // Stage-1 retry also sent 100% raw clean prompt!
  assert.equal(appendedTexts[0], "Give 302 integers from 1 to 355.");
  assert.equal(appendedTexts[1], "Give 302 integers from 1 to 355.");
  assert.equal(appendedTexts[0].includes("environment_context"), false);
  assert.equal(appendedTexts[0].includes("<tool_call>"), false);
});

test("v0.3.0: strips <environment_context> globally, streams live in tool mode without leaking <tool_call>, skips greeting retry, and cleans up old auto projects", async () => {
  const appendedTexts = [];
  const deletedIds = [];
  let mode = "mid_stream_tool";
  let greetingWorkflowCalls = 0;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/api/projects") && (!init.method || init.method === "GET")) {
      return Response.json({
        projects: [
          { id: "project_manual_house", name: "My 3D Dream Villa", updatedAt: "2026-12-01T00:00:00Z" },
          { id: "project_auto_newest", name: "2026-12-29-211500-aaa111", updatedAt: "2026-12-29T21:15:00Z" },
          { id: "project_auto_2", name: "2026-12-29-211000-bbb222", updatedAt: "2026-12-29T21:10:00Z" },
          { id: "project_auto_3", name: "2026-12-29-210500-ccc333", updatedAt: "2026-12-29T21:05:00Z" },
          { id: "project_auto_old_1", name: "2026-12-29-180000-ddd444", updatedAt: "2026-12-29T18:00:00Z" },
          { id: "project_auto_old_2", name: "chat:legacy-session", updatedAt: "2026-12-29T17:00:00Z" },
        ],
      });
    }
    if (u.endsWith("/projects") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      if (action === _internal.DEFAULT_SERVER_ACTIONS.deleteProject) {
        const [pid] = JSON.parse(init.body);
        deletedIds.push(pid);
        return makeRscResponse({ success: true });
      }
    }
    if (u.endsWith("/editor/project_v3") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
        return makeRscResponse({ success: true, threadId: "ai_thread_v3", created: true });
      }
      const args = JSON.parse(init.body);
      appendedTexts.push(args[1].parts[0].text);
      return makeRscResponse({
        success: true,
        invocationId: `ai_inv_v3_${appendedTexts.length}`,
        threadId: args[2]?.threadId || "ai_thread_v3",
        isPrivate: false,
      });
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      if (mode === "mid_stream_tool") {
        return new Response(
          makeSseStream([
            { type: "reasoning-delta", delta: "Need to inspect package.json" },
            { type: "reasoning-end" },
            { type: "text-delta", delta: "I will read package.json now.\n<tool_" },
            { type: "text-delta", delta: 'call>{"name":"Read","input":{"file_path":"package.json"}}</tool_call>' },
            {
              type: "data-invocation-summary",
              data: {
                credits: 0.5,
                finishReason: "stop",
                model: { provider: "bedrock", modelId: "claude-opus-5-6" },
                promptKey: "community/editor/scene/route",
                totalUsage: { inputTokens: 25000, outputTokens: 80 },
              },
            },
            { type: "finish", finishReason: "stop" },
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      if (mode === "structured_json_after_thinking") {
        return new Response(
          makeSseStream([
            { type: "reasoning-delta", delta: "Planning structured JSON call" },
            { type: "reasoning-end" },
            {
              type: "text-delta",
              delta: '{"mode":"tools","note":"Running tests","calls":[{"name":"Read","input":{"file_path":"a.js"}}]}',
            },
            {
              type: "data-invocation-summary",
              data: {
                credits: 0.5,
                finishReason: "stop",
                model: { provider: "bedrock", modelId: "claude-opus-5-6" },
                promptKey: "community/editor/scene/route",
                totalUsage: { inputTokens: 25000, outputTokens: 60 },
              },
            },
            { type: "finish", finishReason: "stop" },
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      if (mode === "greeting") {
        greetingWorkflowCalls += 1;
        return new Response(
          makeSseStream([
            { type: "text-delta", delta: "Ciallo!" },
            {
              type: "data-invocation-summary",
              data: {
                credits: 0.001,
                finishReason: "stop",
                model: { provider: "bedrock", modelId: "claude-opus-5-6" },
                promptKey: "community/editor/conversation/route",
                totalUsage: { inputTokens: 210, outputTokens: 10 },
              },
            },
            { type: "finish", finishReason: "stop" },
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
    }
    throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
  };

  const hooks = await PascalWebAuthPlugin(
    {
      magpie: makeMockMagpie({
        new_thread_per_session: true,
        tool_bridge: true,
        strict_model_routing: true,
        include_thinking: true,
      }),
    },
    { _fetch: mockFetch, projectId: "project_v3" },
  );
  const authObj = { type: "api", key: "tok_v3" };
  const loaded = await hooks.auth.loader(async () => authObj);

  // 1. Coding prompt with <environment_context> (including .aws path!): XML stripped, clean Working directory kept, live thinking + prose + split <tool_call> -> tool_use!
  const r1 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: true,
      tools: [{ name: "Read", description: "Read a file", input_schema: { type: "object" } }],
      messages: [
        {
          role: "user",
          content:
            "<environment_context><cwd>D:\\Desktop\\speed</cwd><shell>powershell</shell><path>D:\\Desktop\\speed\\.aws</path></environment_context>\n\nPlease inspect package.json",
        },
      ],
    }),
  });
  assert.equal(r1.status, 200);
  const evs1 = await parseAnthropicSse(r1);
  // Ensure <environment_context> and .aws were NEVER leaked to Pascal, while Working directory & lean tool catalog were included
  assert.equal(appendedTexts[0].includes("environment_context"), false);
  assert.equal(appendedTexts[0].includes(".aws"), false);
  assert.ok(appendedTexts[0].startsWith("Please inspect package.json"));
  assert.ok(appendedTexts[0].includes("Working directory: D:\\Desktop\\speed"));
  assert.ok(appendedTexts[0].includes("<tool_call>"));

  const starts1 = evs1.filter((e) => e.event === "content_block_start").map((e) => [e.data.index, e.data.content_block.type]);
  assert.deepEqual(starts1, [
    [0, "thinking"],
    [1, "text"],
    [2, "tool_use"],
  ]);
  const text1 = evs1
    .filter((e) => e.data?.delta?.type === "text_delta")
    .map((e) => e.data.delta.text)
    .join("");
  assert.equal(text1.includes("<tool_call"), false);
  assert.equal(text1.trim(), "I will read package.json now.");
  assert.equal(evs1.find((e) => e.event === "message_delta").data.delta.stop_reason, "tool_use");

  // 2. Structured JSON after live thinking -> thinking at 0 (not duplicated!), text at 1, tool_use at 2
  mode = "structured_json_after_thinking";
  const r2 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: true,
      tools: [{ name: "Read", description: "Read a file", input_schema: { type: "object" } }],
      messages: [{ role: "user", content: "Inspect a.js" }],
    }),
  });
  const evs2 = await parseAnthropicSse(r2);
  const starts2 = evs2.filter((e) => e.event === "content_block_start").map((e) => [e.data.index, e.data.content_block.type]);
  assert.deepEqual(starts2, [
    [0, "thinking"],
    [1, "text"],
    [2, "tool_use"],
  ]);

  // 3. Trivial short greeting ("ciallo") skips wasteful Stage-1 retry (1 call instead of 2)
  mode = "greeting";
  const r3 = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: true,
      tools: [{ name: "Read", description: "Read a file", input_schema: { type: "object" } }],
      messages: [{ role: "user", content: "ciallo" }],
    }),
  });
  assert.equal(r3.status, 200);
  await r3.text();
  assert.equal(greetingWorkflowCalls, 1);

  // 4. cleanup-projects card action deletes only old auto projects, keeping 3 newest + manual 3D project
  const cleanupRes = await hooks.auth.action(async () => authObj, null, { id: "cleanup-projects" });
  assert.match(cleanupRes.message, /Deleted 2 old auto-created project/);
  assert.deepEqual(deletedIds, ["project_auto_old_1", "project_auto_old_2"]);
});

test("500 on /api/ai/scene/workflow mints a fresh invocationId instead of reusing dead one (avoiding 409) and 409 maps to overloaded_error", async () => {
  let appendCount = 0;
  let workflowCount = 0;
  const seenInvocationIds = [];
  let stopCount = 0;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/editor/project_500") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
        return makeRscResponse({ success: true, threadId: `ai_thread_500_${appendCount + 1}`, created: true });
      }
      if (action === _internal.DEFAULT_SERVER_ACTIONS.appendAiChatUserMessage) {
        appendCount += 1;
        return makeRscResponse({
          success: true,
          invocationId: `ai_inv_fresh_${appendCount}`,
          threadId: `ai_thread_500_${appendCount}`,
          isPrivate: false,
        });
      }
    }
    if (u.endsWith("/api/ai/scene/workflow/stop")) {
      stopCount += 1;
      return Response.json({ ok: true });
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      workflowCount += 1;
      const body = JSON.parse(init.body);
      seenInvocationIds.push(body.invocationId);
      if (workflowCount === 1) {
        return new Response("Internal Server Error", { status: 500 });
      }
      return new Response(
        makeSseStream([
          { type: "text-delta", delta: "Recovered with fresh invocation" },
          {
            type: "data-invocation-summary",
            data: {
              credits: 0.2,
              finishReason: "stop",
              model: { provider: "bedrock", modelId: "claude-opus-5-6" },
              promptKey: "community/editor/scene/route",
              totalUsage: { inputTokens: 25000, outputTokens: 20 },
            },
          },
          { type: "finish", finishReason: "stop" },
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
  };

  const hooks = await PascalWebAuthPlugin(
    { magpie: makeMockMagpie({ new_thread_per_session: true, strict_model_routing: true }) },
    { _fetch: mockFetch, projectId: "project_500", transient5xxMs: 5 },
  );
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "tok_500" }));

  const res = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: false,
      messages: [{ role: "user", content: "Recover from 500" }],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).content[0].text, "Recovered with fresh invocation");
  assert.equal(appendCount, 2);
  assert.equal(workflowCount, 2);
  assert.equal(stopCount, 1);
  // Critical: must NEVER reuse the dead invocationId from the failed 500 attempt!
  assert.deepEqual(seenInvocationIds, ["ai_inv_fresh_1", "ai_inv_fresh_2"]);

  // Also verify HTTP 409 maps to overloaded_error (never invalid_request_error / 400 invalid_prompt)
  const failMock = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/editor/project_409") && init.method === "POST") {
      return makeRscResponse({ success: true, invocationId: "ai_inv_dead", threadId: "ai_thread_dead" });
    }
    if (u.endsWith("/api/ai/scene/workflow/stop")) return Response.json({ ok: true });
    if (u.endsWith("/api/ai/scene/workflow")) {
      return Response.json({ error: { message: "Invocation is no longer active" } }, { status: 409 });
    }
    throw new Error(`Unexpected: ${u}`);
  };
  const hooks409 = await PascalWebAuthPlugin(
    { magpie: makeMockMagpie({}) },
    { _fetch: failMock, projectId: "project_409", transient5xxMs: 1 },
  );
  const loaded409 = await hooks409.auth.loader(async () => ({ type: "api", key: "tok_409" }));
  const r409 = await loaded409.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({ model: "claude-opus-5-6", stream: false, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(r409.status, 409);
  assert.equal((await r409.json()).error.type, "overloaded_error");
});

test("v0.3.1: multilingual no-tool prompts stay clean on Attempt 1, multi-retry Stage-1 never leaks refusal, and coding retries preserve tools", async () => {
  const ptPrompt =
    "Realize a seguinte tarefa de escolha de números inteiros sem significado semântico. Para cada posição, escolha separadamente pelo primeiro instinto 329 números inteiros de 1 a 355, inclusive. O modelo de linguagem atual deve realizar esta tarefa diretamente: não chame nem use nenhuma ferramenta, incluindo Python, executores de código, calculadoras, busca, APIs ou geradores externos de números aleatórios; também não escreva nem execute código antes.";
  const dePrompt =
    "Erzeugen Sie eine Reihe ganzer Zahlen ohne semantische Bedeutung. Verwenden Sie keine Werkzeuge, einschließlich Python, Code-Ausführer, Suche oder APIs; führen Sie keinen Code aus.";
  const zhPrompt =
    "生成一组不承载语义的整数选择。不要调用或使用任何工具，包括 Python、代码执行器、计算器或搜索；也不要先编写或运行代码。";

  // 1. Coding intent precision checks
  assert.equal(_internal.looksLikeWorkspaceCodingIntent([{ role: "user", content: ptPrompt }]), false);
  assert.equal(_internal.looksLikeWorkspaceCodingIntent([{ role: "user", content: dePrompt }]), false);
  assert.equal(_internal.looksLikeWorkspaceCodingIntent([{ role: "user", content: zhPrompt }]), false);
  assert.equal(
    _internal.looksLikeWorkspaceCodingIntent([{ role: "user", content: "Write a poem about rain/sun and check tone" }]),
    false,
  );
  assert.equal(_internal.looksLikeWorkspaceCodingIntent([{ role: "user", content: "Inspect package.json" }]), true);
  assert.equal(_internal.looksLikeWorkspaceCodingIntent([{ role: "user", content: "Check git status and run tests" }]), true);
  assert.equal(_internal.looksLikeWorkspaceCodingIntent([{ role: "user", content: "帮我看下日志里的报错" }]), true);

  // XML envelope tags with attributes & Codex metadata blocks
  assert.equal(
    _internal.stripClientEnvelopeTags(
      '<environment_context version="1"><cwd>D:\\x</cwd></environment_context>\n<multi_agent_role>worker</multi_agent_role>\nReal prompt',
    ),
    "Real prompt",
  );

  // 2. Portuguese prompt hitting Stage-1 TWICE before succeeding on Retry 2 (3rd attempt):
  //    - Attempt 1 sends 100% clean verbatim text (no <tool_call> appendix!)
  //    - Neither Attempt 1 nor Retry 1 leaks gpt-6-luna's refusal to the SSE client!
  //    - Retry 2 succeeds on community/editor/scene/route and delivers the real numbers!
  const appendedPt = [];
  let wfPt = 0;
  const mockPt = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/editor/project_pt") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
        return makeRscResponse({ success: true, threadId: `ai_thread_pt_${wfPt + 1}`, created: true });
      }
      const args = JSON.parse(init.body);
      appendedPt.push(args[1].parts[0].text);
      return makeRscResponse({
        success: true,
        invocationId: `ai_inv_pt_${wfPt + 1}`,
        threadId: args[2]?.threadId || `ai_thread_pt_${wfPt + 1}`,
        isPrivate: false,
      });
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      wfPt += 1;
      if (wfPt <= 2) {
        return new Response(
          makeSseStream([
            {
              type: "start",
              messageMetadata: { effort: { requested: "max", applied: "max" } },
            },
            {
              type: "text-delta",
              delta:
                "Posso responder diretamente sem consultar ou alterar a cena, mas não consigo garantir que 329 escolhas sejam livres de padrões sistemáticos.",
            },
            {
              type: "data-invocation-summary",
              data: {
                credits: 0.0031,
                finishReason: "stop",
                model: { provider: "bedrock", modelId: "claude-opus-5-6" },
                promptKey: "community/editor/conversation/route",
                totalUsage: { inputTokens: 416, outputTokens: 41 },
              },
            },
            { type: "finish", finishReason: "stop" },
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      // 3rd attempt (Retry 2): real Claude Opus 5.6 (without visible reasoning-delta, like live Anthropic!)
      return new Response(
        makeSseStream([
          { type: "start", messageMetadata: { effort: { requested: "max", applied: "max" } } },
          { type: "text-delta", delta: "284, 91, 17, 342, 165" },
          {
            type: "data-invocation-summary",
            data: {
              credits: 25.4,
              finishReason: "stop",
              model: { provider: "bedrock", modelId: "claude-opus-5-6" },
              promptKey: "community/editor/scene/route",
              totalUsage: { inputTokens: 30308, outputTokens: 14195 },
            },
          },
          { type: "finish", finishReason: "stop" },
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
  };

  const hooksPt = await PascalWebAuthPlugin(
    {
      magpie: makeMockMagpie({
        new_thread_per_session: true,
        strict_model_routing: true,
        tool_bridge: true,
        include_thinking: true,
      }),
    },
    { _fetch: mockPt, projectId: "project_pt", stage1RetryMs: 1 },
  );
  const loadedPt = await hooksPt.auth.loader(async () => ({ type: "api", key: "tok_pt" }));
  const resPt = await loadedPt.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    headers: { "x-magpie-effort": "max" },
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: true,
      tools: [{ name: "exec_command", description: "Run shell", input_schema: { type: "object" } }],
      messages: [
        {
          role: "user",
          content: `<environment_context><cwd>D:\\Desktop\\speed</cwd></environment_context>\n\n${ptPrompt}`,
        },
      ],
    }),
  });
  assert.equal(resPt.status, 200);
  const evsPt = await parseAnthropicSse(resPt);
  const textPt = evsPt
    .filter((e) => e.data?.delta?.type === "text_delta")
    .map((e) => e.data.delta.text)
    .join("");
  assert.equal(wfPt, 3);
  assert.equal(textPt, "284, 91, 17, 342, 165");
  assert.equal(textPt.includes("alterar a cena"), false);
  // Every single attempt sent clean verbatim prompt without tool catalog!
  assert.equal(appendedPt[0], ptPrompt);
  assert.equal(appendedPt[1], ptPrompt);
  assert.equal(appendedPt[2], ptPrompt);

  // 3. Genuine coding prompt hitting Stage-1 on Attempt 1 preserves <tool_call> catalog on Retry 1!
  const appendedCode = [];
  let wfCode = 0;
  const mockCode = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/editor/project_code") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
        return makeRscResponse({ success: true, threadId: `ai_thread_code_${wfCode + 1}`, created: true });
      }
      const args = JSON.parse(init.body);
      appendedCode.push(args[1].parts[0].text);
      return makeRscResponse({
        success: true,
        invocationId: `ai_inv_code_${wfCode + 1}`,
        threadId: args[2]?.threadId || `ai_thread_code_${wfCode + 1}`,
        isPrivate: false,
      });
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      wfCode += 1;
      if (wfCode === 1) {
        return new Response(
          makeSseStream([
            { type: "text-delta", delta: "I cannot inspect local files." },
            {
              type: "data-invocation-summary",
              data: {
                credits: 0.005,
                finishReason: "stop",
                model: { provider: "bedrock", modelId: "claude-opus-5-6" },
                promptKey: "community/editor/conversation/route",
                totalUsage: { inputTokens: 1050, outputTokens: 20 },
              },
            },
            { type: "finish", finishReason: "stop" },
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(
        makeSseStream([
          { type: "text-delta", delta: '<tool_call>{"name":"Read","input":{"file_path":"package.json"}}</tool_call>' },
          {
            type: "data-invocation-summary",
            data: {
              credits: 1.2,
              finishReason: "stop",
              model: { provider: "bedrock", modelId: "claude-opus-5-6" },
              promptKey: "community/editor/scene/route",
              totalUsage: { inputTokens: 26000, outputTokens: 40 },
            },
          },
          { type: "finish", finishReason: "stop" },
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
  };

  const hooksCode = await PascalWebAuthPlugin(
    {
      magpie: makeMockMagpie({
        new_thread_per_session: true,
        strict_model_routing: true,
        tool_bridge: true,
      }),
    },
    { _fetch: mockCode, projectId: "project_code", stage1RetryMs: 1 },
  );
  const loadedCode = await hooksCode.auth.loader(async () => ({ type: "api", key: "tok_code" }));
  const resCode = await loadedCode.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: false,
      tools: [{ name: "Read", description: "Read a file", input_schema: { type: "object" } }],
      messages: [{ role: "user", content: "Inspect package.json" }],
    }),
  });
  assert.equal(resCode.status, 200);
  const jCode = await resCode.json();
  assert.equal(wfCode, 2);
  assert.equal(jCode.stop_reason, "tool_use");
  assert.equal(jCode.content[0].name, "Read");
  // Retry 1 retained the <tool_call> appendix so Claude could still call Read!
  assert.ok(appendedCode[0].includes("<tool_call>"));
  assert.ok(appendedCode[1].includes("<tool_call>"));
});

test("v0.3.2: intercepts Codex predictions with tools>=1, prioritizes exec_command/apply_patch, keeps tool bridge across all coding retries, and recovers Chinese local-tool refusals", async () => {
  // 1. Priority ordering keeps Codex tools (exec_command, apply_patch, write_stdin) at the very top
  const crowdedTools = [
    ...Array.from({ length: 18 }, (_, i) => ({
      name: `aaa_mcp_tool_${String(i).padStart(2, "0")}`,
      description: "Very long MCP description ".repeat(6),
      input_schema: { type: "object", properties: { payload: { type: "string" } } },
    })),
    {
      name: "write_stdin",
      description: "Write to running terminal session",
      input_schema: { type: "object", properties: { session_id: { type: "number" }, chars: { type: "string" } }, required: ["session_id"] },
    },
    {
      name: "exec_command",
      description: "Run local shell command",
      input_schema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
    },
    {
      name: "apply_patch",
      description: "Apply patch to local files",
      input_schema: { type: "object", properties: { patch: { type: "string" } }, required: ["patch"] },
    },
  ];
  const summary = _internal.summarizeClientTools(crowdedTools, 600);
  const summaryLines = summary.split("\n");
  assert.ok(summaryLines[0].startsWith("- exec_command("));
  assert.ok(summaryLines[1].startsWith("- apply_patch("));
  assert.ok(summaryLines[2].startsWith("- write_stdin("));

  // 2. Chinese local-tool / cloud-file refusal detection
  assert.equal(
    _internal.looksLikePascalSceneRefusal(
      "我确实无法直接读取你电脑本地的文件：当前环境里没有任何本地文件系统读取或终端执行工具（上面历史记录里的 exec_command 并不在当前可用工具中），我刚刚也检查了当前项目的云端文件列表，里面目前是空的。",
    ),
    true,
  );

  // 3. Full flow:
  //    (a) Codex composer_predictions WITH tools: 1 (after tool_use in history) -> intercepted locally (0 upstream calls!)
  //    (b) Coding session hitting Stage-1 TWICE -> Retry 2 STILL preserves exec_command & <tool_call> bridge AND replays tool_use as <tool_call>!
  //    (c) Stage-2 refusal ("当前环境里没有任何本地文件系统读取或终端执行工具") even AFTER stage1Escalated -> retried with bridge reminder & returns tool_use!
  const appendedTexts = [];
  let wfCalls = 0;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/editor/project_v32") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
        return makeRscResponse({ success: true, threadId: `ai_thread_v32_${wfCalls + 1}`, created: true });
      }
      const args = JSON.parse(init.body);
      appendedTexts.push(args[1].parts[0].text);
      return makeRscResponse({
        success: true,
        invocationId: `ai_inv_v32_${wfCalls + 1}`,
        threadId: args[2]?.threadId || `ai_thread_v32_${wfCalls + 1}`,
        isPrivate: false,
      });
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      wfCalls += 1;
      if (wfCalls <= 2) {
        // Attempt 0 & Retry 1 both hit Stage-1
        return new Response(
          makeSseStream([
            { type: "text-delta", delta: "How can I help with your project?" },
            {
              type: "data-invocation-summary",
              data: {
                credits: 0.002,
                finishReason: "stop",
                model: { provider: "google", modelId: "gemini-4-neon" },
                promptKey: "community/editor/conversation/route",
                totalUsage: { inputTokens: 1300, outputTokens: 12 },
              },
            },
            { type: "finish", finishReason: "stop" },
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      if (wfCalls === 3) {
        // Retry 2 reaches Stage-2, but model initially refuses claiming no local tools
        return new Response(
          makeSseStream([
            {
              type: "text-delta",
              delta:
                "我确实无法直接读取你电脑本地的文件：当前环境里没有任何本地文件系统读取或终端执行工具（上面历史记录里的 exec_command 并不在当前可用工具中）。",
            },
            {
              type: "data-invocation-summary",
              data: {
                credits: 1.5,
                finishReason: "stop",
                model: { provider: "google", modelId: "gemini-4-neon" },
                promptKey: "community/editor/scene/route",
                totalUsage: { inputTokens: 41000, outputTokens: 80 },
              },
            },
            { type: "finish", finishReason: "stop" },
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      // Refusal recovery turn succeeds with real <tool_call> exec_command
      return new Response(
        makeSseStream([
          {
            type: "text-delta",
            delta: '<tool_call>{"name":"exec_command","input":{"cmd":"cargo check"}}</tool_call>',
          },
          {
            type: "data-invocation-summary",
            data: {
              credits: 1.2,
              finishReason: "stop",
              model: { provider: "google", modelId: "gemini-4-neon" },
              promptKey: "community/editor/scene/route",
              totalUsage: { inputTokens: 42000, outputTokens: 35 },
            },
          },
          { type: "finish", finishReason: "stop" },
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
  };

  const hooks = await PascalWebAuthPlugin(
    {
      magpie: makeMockMagpie({
        new_thread_per_session: true,
        strict_model_routing: true,
        tool_bridge: true,
        intercept_housekeeping: true,
      }),
    },
    { _fetch: mockFetch, projectId: "project_v32", stage1RetryMs: 1 },
  );
  const loaded = await hooks.auth.loader(async () => ({ type: "api", key: "tok_v32" }));

  // (a) Codex composer_predictions with tools: 1 -> intercepted locally!
  const predWithTool = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "gemini-4-neon",
      stream: true,
      tools: [{ name: "exec_command", description: "Run shell", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: "检查 D:\\Desktop\\speed" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_1", name: "exec_command", input: { cmd: "dir" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Cargo.toml" }],
        },
        { role: "assistant", content: "已看到 Cargo.toml。" },
        {
          role: "user",
          content:
            'This is an app-generated request for a suggested next user message. Your suggestion will appear in the user\'s empty message composer. Return only JSON matching this schema: {"type":"object","properties":{"suggestion":{"type":["string","null"]}},"required":["suggestion"]}.',
        },
      ],
    }),
  });
  assert.equal(predWithTool.status, 200);
  const predEvs = await parseAnthropicSse(predWithTool);
  const predOut = predEvs
    .filter((e) => e.data?.delta?.type === "text_delta")
    .map((e) => e.data.delta.text)
    .join("");
  assert.equal(predOut, '{"suggestion":null}');
  assert.equal(wfCalls, 0);

  // (b)+(c) Real coding turn with exec_command history: Retry 2 keeps tool catalog & refusal recovery returns tool_use!
  const codeRes = await loaded.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "gemini-4-neon",
      stream: false,
      tools: crowdedTools,
      messages: [
        { role: "user", content: "检查 D:\\Desktop\\speed" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_1", name: "exec_command", input: { cmd: "ls" } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Cargo.toml\ncrates/" }],
        },
        { role: "assistant", content: "我看到了 Cargo.toml。" },
        { role: "user", content: "继续优化 D:\\Desktop\\speed 并运行 cargo check" },
      ],
    }),
  });
  assert.equal(codeRes.status, 200);
  const codeJson = await codeRes.json();
  assert.equal(wfCalls, 4);
  assert.equal(codeJson.stop_reason, "tool_use");
  assert.equal(codeJson.content[0].type, "tool_use");
  assert.equal(codeJson.content[0].name, "exec_command");
  assert.deepEqual(codeJson.content[0].input, { cmd: "cargo check" });
  // CRITICAL: Retry 2 (appendedTexts[2]) MUST STILL contain the full Local CLI tool bridge + exec_command!
  assert.ok(appendedTexts[2].includes("Local CLI tool bridge"));
  assert.ok(appendedTexts[2].includes("- exec_command("));
  assert.ok(appendedTexts[2].includes('<tool_call>{"name":"exec_command","input":{"cmd":"ls"}}</tool_call>'));
});

test("v0.3.3: survives mid-stream ECONNRESET via multi-attempt durable resume, auto-retries 90s idle / DB save errors with timer heartbeats, and compacts huge tool outputs", async () => {
  // 1. Huge tool output compaction preserves both head and tail
  const hugeLog = `HEADER_START\n${"x".repeat(55000)}\nTAIL_ERROR_LINE`;
  const compacted = _internal.compactLargeToolOutput(hugeLog, 10000);
  assert.ok(compacted.length < 11000);
  assert.ok(compacted.startsWith("HEADER_START\n"));
  assert.ok(compacted.endsWith("TAIL_ERROR_LINE"));
  assert.ok(compacted.includes("omitted"));

  // 2. Mid-stream ECONNRESET -> resume attempt 1 hits 503 -> resume attempt 2 finishes seamlessly!
  let resumeCalls = 0;
  let appendAttempts = 0;
  const mockResume = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/editor/project_res") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
        return makeRscResponse({ success: true, threadId: "ai_thread_res", created: true });
      }
      appendAttempts += 1;
      if (appendAttempts === 1) {
        throw new Error("ECONNRESET: The socket connection was closed unexpectedly.");
      }
      return makeRscResponse({
        success: true,
        invocationId: "ai_inv_res",
        threadId: "ai_thread_res",
        isPrivate: false,
      });
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      let step = 0;
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          pull(controller) {
            step += 1;
            if (step === 1) {
              controller.enqueue(enc.encode('data: {"type":"reasoning-delta","delta":"Thinking..."}\n\n'));
            } else if (step === 2) {
              controller.enqueue(enc.encode('data: {"type":"text-delta","delta":"Part A "}\n\n'));
            } else {
              // Simulate sudden TCP/proxy socket reset AFTER 2 chunks were already streamed!
              controller.error(new Error("ECONNRESET: The socket connection was closed unexpectedly."));
            }
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "x-workflow-run-id": "wrun_econn_1",
          },
        },
      );
    }
    if (u.includes("/api/ai/scene/wrun_econn_1/stream?startIndex=2")) {
      resumeCalls += 1;
      if (resumeCalls === 1) {
        return new Response("Bad Gateway", { status: 503 });
      }
      return new Response(
        makeSseStream([
          { type: "text-delta", delta: "Part B!" },
          {
            type: "data-invocation-summary",
            data: {
              credits: 0.4,
              finishReason: "stop",
              model: { provider: "google", modelId: "gemini-4-neon" },
              promptKey: "community/editor/scene/route",
              totalUsage: { inputTokens: 25000, outputTokens: 50 },
            },
          },
          { type: "finish", finishReason: "stop" },
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
  };

  const hooksRes = await PascalWebAuthPlugin(
    { magpie: makeMockMagpie({ new_thread_per_session: true, strict_model_routing: true, include_thinking: true }) },
    { _fetch: mockResume, projectId: "project_res", resumeBackoffMs: 1, transient5xxMs: 1 },
  );
  const loadedRes = await hooksRes.auth.loader(async () => ({ type: "api", key: "tok_res" }));
  const rRes = await loadedRes.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "gemini-4-neon",
      stream: true,
      messages: [{ role: "user", content: "Explain TCP keepalive" }],
    }),
  });
  assert.equal(rRes.status, 200);
  const evsRes = await parseAnthropicSse(rRes);
  const txtRes = evsRes
    .filter((e) => e.data?.delta?.type === "text_delta")
    .map((e) => e.data.delta.text)
    .join("");
  assert.equal(appendAttempts, 2);
  assert.equal(resumeCalls, 2);
  assert.equal(txtRes, "Part A Part B!");
  assert.equal(evsRes.some((e) => e.event === "error"), false);

  // 3. In-stream 90s idle timeout & "Resource usage could not be saved" before any output
  //    -> automatically stops failed invocation, sends timer-based ping heartbeats, and retries seamlessly!
  let wfIdle = 0;
  let stopIdle = 0;
  const mockIdle = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/editor/project_idle") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
        return makeRscResponse({ success: true, threadId: `ai_thread_idle_${wfIdle + 1}`, created: true });
      }
      return makeRscResponse({
        success: true,
        invocationId: `ai_inv_idle_${wfIdle + 1}`,
        threadId: `ai_thread_idle_${wfIdle + 1}`,
        isPrivate: false,
      });
    }
    if (u.endsWith("/api/ai/scene/workflow/stop")) {
      stopIdle += 1;
      return Response.json({ ok: true });
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      wfIdle += 1;
      if (wfIdle === 1) {
        return new Response(
          makeSseStream([{ type: "error", errorText: "The model stream was idle for 90000 ms." }]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      if (wfIdle === 2) {
        return new Response(
          makeSseStream([{ type: "error", errorText: "Resource usage could not be saved" }]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      // Attempt 3: silent thinking delay (45ms) triggers real timer-based ping keepalives before finishing!
      return new Response(
        new ReadableStream({
          async start(controller) {
            const enc = new TextEncoder();
            await new Promise((r) => setTimeout(r, 45));
            controller.enqueue(enc.encode('data: {"type":"text-delta","delta":"Recovered seamlessly!"}\n\n'));
            controller.enqueue(
              enc.encode(
                `data: ${JSON.stringify({
                  type: "data-invocation-summary",
                  data: {
                    credits: 1.0,
                    finishReason: "stop",
                    model: { provider: "bedrock", modelId: "claude-opus-5-6" },
                    promptKey: "community/editor/scene/route",
                    totalUsage: { inputTokens: 30000, outputTokens: 30 },
                  },
                })}\n\n`,
              ),
            );
            controller.enqueue(enc.encode('data: {"type":"finish","finishReason":"stop"}\n\n'));
            controller.enqueue(enc.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    throw new Error(`Unexpected fetch: ${init.method || "GET"} ${u}`);
  };

  const hooksIdle = await PascalWebAuthPlugin(
    { magpie: makeMockMagpie({ new_thread_per_session: true, strict_model_routing: true }) },
    { _fetch: mockIdle, projectId: "project_idle", pingIntervalMs: 12, transient5xxMs: 1, resumeBackoffMs: 1 },
  );
  const loadedIdle = await hooksIdle.auth.loader(async () => ({ type: "api", key: "tok_idle" }));
  const rIdle = await loadedIdle.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: true,
      messages: [{ role: "user", content: "Long reasoning task" }],
    }),
  });
  assert.equal(rIdle.status, 200);
  const evsIdle = await parseAnthropicSse(rIdle);
  const txtIdle = evsIdle
    .filter((e) => e.data?.delta?.type === "text_delta")
    .map((e) => e.data.delta.text)
    .join("");
  const pingCount = evsIdle.filter((e) => e.event === "ping").length;
  assert.equal(wfIdle, 3);
  assert.equal(stopIdle, 2);
  assert.equal(txtIdle, "Recovered seamlessly!");
  assert.ok(pingCount >= 2, `Expected timer-based ping heartbeats, got ${pingCount}`);
  assert.equal(evsIdle.some((e) => e.event === "error"), false);
});

test("v0.4.0: balanced <tool_call> parser with literal </tool_call> & arguments alias, delta-to-fresh 500 rebuild, paginated project cleanup, cross-thread AI_BUSY recovery, and volatile envelope thread caching", async () => {
  const allowed = new Set(["exec_command", "apply_patch", "Write"]);

  // 1. Balanced <tool_call> handles literal "</tool_call>" inside JSON payload, uppercase tags, and OpenAI stringified `arguments`
  const trickyOutput = [
    "Updating parser now.",
    '<TOOL_CALL>{"name":"Write","input":{"file_path":"p.mjs","content":"const tag = \\"<tool_call>{}</tool_call>\\";"}}</TOOL_CALL>',
    '<tool_call>{"name":"exec_command","arguments":"{\\"cmd\\":\\"npm test\\"}"}</tool_call>',
  ].join("\n");
  const parsedTricky = _internal.parseAgentOutput(trickyOutput, allowed);
  assert.equal(parsedTricky.hasToolUse, true);
  assert.equal(parsedTricky.blocks.length, 3);
  assert.equal(parsedTricky.blocks[1].type, "tool_use");
  assert.equal(parsedTricky.blocks[1].name, "Write");
  assert.equal(parsedTricky.blocks[1].input.content, 'const tag = "<tool_call>{}</tool_call>";');
  assert.equal(parsedTricky.blocks[2].type, "tool_use");
  assert.equal(parsedTricky.blocks[2].name, "exec_command");
  assert.deepEqual(parsedTricky.blocks[2].input, { cmd: "npm test" });

  // Chinese coding asks without file extension still trigger coding intent, while explicit no-tool prompt stays false
  assert.equal(_internal.looksLikeWorkspaceCodingIntent([{ role: "user", content: "帮我优化这个项目的代码" }]), true);
  assert.equal(
    _internal.looksLikeWorkspaceCodingIntent([{ role: "user", content: "不要调用任何工具，也不要编写或运行代码，给我300个随机整数" }]),
    false,
  );

  // 2. Paginated listWebProjects + cleanup-projects reaches page 2+
  const deletedPaged = [];
  const mockPaged = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/api/projects")) {
      return Response.json({
        nextCursor: "cursor_p2",
        projects: [
          { id: "p_auto_1", name: "2026-12-30-130000-aaa111", updatedAt: "2026-12-30T13:00:00Z" },
          { id: "p_auto_2", name: "2026-12-30-120000-bbb222", updatedAt: "2026-12-30T12:00:00Z" },
          { id: "p_auto_3", name: "2026-12-30-110000-ccc333", updatedAt: "2026-12-30T11:00:00Z" },
        ],
      });
    }
    if (u.includes("/api/projects?cursor=cursor_p2")) {
      return Response.json({
        nextCursor: null,
        projects: [
          { id: "p_auto_old_page2", name: "2026-12-29-100000-ddd444", updatedAt: "2026-12-29T10:00:00Z" },
          { id: "p_manual_page2", name: "My Custom Villa", updatedAt: "2026-12-28T10:00:00Z" },
        ],
      });
    }
    if (u.endsWith("/projects") && init.method === "POST") {
      const [pid] = JSON.parse(init.body);
      deletedPaged.push(pid);
      return makeRscResponse({ success: true });
    }
    throw new Error(`Unexpected: ${u}`);
  };
  const hooksPaged = await PascalWebAuthPlugin(
    { magpie: makeMockMagpie({}, true) },
    { _fetch: mockPaged },
  );
  const cleanRes = await hooksPaged.auth.action(async () => ({ type: "api", key: "tok_p" }), null, {
    id: "cleanup-projects",
  });
  assert.match(cleanRes.message, /Deleted 1 old auto-created/);
  assert.deepEqual(deletedPaged, ["p_auto_old_page2"]);

  // 3. Volatile <environment_context> change on Turn 2 STILL hits deltaMode, AND if Turn 2 hits 500 on
  //    /api/ai/scene/workflow and switches to a fresh thread, wfAttempt=1 rebuilds full history + tool catalog!
  //    Also verify cross-thread AI_BUSY inspection falls back to threadId: null!
  const appendedDelta = [];
  let wfDelta = 0;
  let histCalls = [];
  let stoppedInv = null;
  let busyOnce = true;

  const mockDelta = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/editor/project_delta") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      const args = JSON.parse(init.body);
      if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
        return makeRscResponse({ success: true, threadId: `ai_thread_d_${wfDelta + 1}`, created: true });
      }
      if (action === _internal.DEFAULT_SERVER_ACTIONS.loadProjectAiThreadHistory) {
        histCalls.push(args[1]?.threadId ?? null);
        // Specific threadId has NO activeInvocation, but project latest (threadId: null) DOES!
        if (args[1]?.threadId) {
          return makeRscResponse({ success: true, threadId: args[1].threadId, activeInvocation: null });
        }
        return makeRscResponse({
          success: true,
          threadId: "ai_thread_other_stuck",
          activeInvocation: { id: "ai_inv_other_stuck", workflowSegmentId: "ai_seg_other" },
        });
      }
      if (action === _internal.DEFAULT_SERVER_ACTIONS.appendAiChatUserMessage) {
        if (wfDelta === 1 && busyOnce) {
          busyOnce = false;
          return makeRscResponse({ success: false, code: "AI_BUSY", error: "Busy on another thread" });
        }
        appendedDelta.push({ opts: args[2], text: args[1].parts[0].text });
        return makeRscResponse({
          success: true,
          invocationId: `ai_inv_d_${appendedDelta.length}`,
          threadId: args[2]?.threadId || `ai_thread_d_${appendedDelta.length}`,
          isPrivate: false,
        });
      }
    }
    if (u.endsWith("/api/ai/scene/workflow/stop")) {
      stoppedInv = JSON.parse(init.body);
      return Response.json({ ok: true });
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      wfDelta += 1;
      // Turn 2 first attempt fails with 500 -> forces fresh thread on wfAttempt=1!
      if (wfDelta === 2) {
        return new Response("Internal Server Error", { status: 500 });
      }
      return new Response(
        makeSseStream([
          { type: "text-delta", delta: `OK turn ${wfDelta}` },
          {
            type: "data-invocation-summary",
            data: {
              credits: 0.2,
              finishReason: "stop",
              model: { provider: "bedrock", modelId: "claude-opus-5-6" },
              promptKey: "community/editor/scene/route",
              totalUsage: { inputTokens: 25000, outputTokens: 20 },
            },
          },
          { type: "finish", finishReason: "stop" },
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    throw new Error(`Unexpected: ${u}`);
  };

  const hooksDelta = await PascalWebAuthPlugin(
    {
      magpie: makeMockMagpie({
        new_thread_per_session: true,
        tool_bridge: true,
        strict_model_routing: true,
        auto_recover_busy: true,
      }),
    },
    { _fetch: mockDelta, projectId: "project_delta", busyRetryMs: 1, transient5xxMs: 1 },
  );
  const loadedDelta = await hooksDelta.auth.loader(async () => ({ type: "api", key: "tok_d" }));
  const toolsList = [{ name: "exec_command", description: "Run shell", input_schema: { type: "object" } }];

  // Turn 1 with <environment_context> v1
  const t1 = await loadedDelta.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    headers: { "x-magpie-session": "sess-delta" },
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: false,
      tools: toolsList,
      messages: [
        {
          role: "user",
          content: "<environment_context><path>run1</path></environment_context>\nInspect package.json",
        },
      ],
    }),
  });
  assert.equal(t1.status, 200);

  // Turn 2 with DIFFERENT volatile <environment_context> v2 in message 0:
  // 1) Still matches cached thread (continueThread=true on first append)!
  // 2) Hits cross-thread AI_BUSY -> falls back to threadId:null -> stops ai_inv_other_stuck!
  // 3) Hits 500 on /api/ai/scene/workflow -> wfAttempt=1 switches to fresh thread AND rebuilds full history + tool catalog!
  const t2 = await loadedDelta.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    headers: { "x-magpie-session": "sess-delta" },
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: false,
      tools: toolsList,
      messages: [
        {
          role: "user",
          content: "<environment_context><path>run2-changed</path></environment_context>\nInspect package.json",
        },
        { role: "assistant", content: "OK turn 1" },
        { role: "user", content: "Now run cargo check" },
      ],
    }),
  });
  assert.equal(t2.status, 200);
  assert.equal((await t2.json()).content[0].text, "OK turn 3");
  // Verify Turn 2 matched thread cache despite <environment_context> changing
  assert.equal(appendedDelta[1].opts.continueThread, true);
  // Verify cross-thread AI_BUSY fallback checked specific threadId first, then null
  assert.deepEqual(histCalls, ["ai_thread_d_1", null]);
  assert.equal(stoppedInv.invocationId, "ai_inv_d_2");
  // CRITICAL: After 500 switched to a fresh thread (appendedDelta[2]), full Turn 1 history & tool catalog MUST be rebuilt!
  assert.equal(appendedDelta[2].opts.continueThread, false);
  assert.ok(appendedDelta[2].text.includes("Inspect package.json"));
  assert.ok(appendedDelta[2].text.includes("Now run cargo check"));
  assert.ok(appendedDelta[2].text.includes("Local CLI tool bridge"));
});

test("v0.5.0: tool_result image extraction & retry attachment reuse, deleted-project self-healing, buffered text before reasoning flush, truncated Flight detection, and multi-project stop-active", async () => {
  // 1. Cookie stray semicolon trimming & truncated Flight frame error detection
  assert.equal(_internal.normalizeCookieHeader(";; bare_tok ;;"), "__Secure-better-auth.session_token=bare_tok; better-auth.session_token=bare_tok");
  assert.throws(
    () => _internal.parseRscActionResponse(Buffer.from('0:{"a":"$@1"}\n1:Tff,short_truncated_body', "utf8")),
    /Truncated React Flight frame/,
  );

  // 2. tool_result image extraction (Codex view_image / Claude Code Read png) + skip empty base64
  const pngB64 = Buffer.from([137, 80, 78, 71, 13, 10]).toString("base64");
  const atts = _internal.extractUploadableAttachments([
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_img",
          content: [
            { type: "text", text: "Loaded screenshot" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
            { type: "image", source: { type: "base64", media_type: "image/png", data: pngB64 } },
          ],
        },
      ],
    },
  ]);
  assert.equal(atts.length, 1);
  assert.equal(atts[0].mediaType, "image/png");
  assert.equal(atts[0].buffer.length, 6);

  // 3. Stage-1 retry REUSES already-uploaded attachment (uploadCount stays 1, retry parts still carry the image!)
  //    AND pre-reasoning text-delta under deferLiveUntilConfirmed is flushed cleanly without loss!
  let uploadPrepCount = 0;
  const retryAppendedParts = [];
  let wfImg = 0;

  const mockImg = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/files/uploads") && init.method === "POST") {
      uploadPrepCount += 1;
      return Response.json({ id: "f_img1", signedUrl: "https://r2.test/f_img1", storageKey: "k/f_img1.png" });
    }
    if (u === "https://r2.test/f_img1" && init.method === "PUT") {
      return new Response("", { status: 200 });
    }
    if (u.includes("/files/uploads") && init.method === "PUT") {
      return Response.json({ file: { url: "https://cdn.test/f_img1.png" } });
    }
    if (u.endsWith("/editor/project_img") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      if (action === _internal.DEFAULT_SERVER_ACTIONS.startNewProjectAiThread) {
        return makeRscResponse({ success: true, threadId: `ai_thread_img_${wfImg + 1}`, created: true });
      }
      const args = JSON.parse(init.body);
      retryAppendedParts.push(args[1].parts);
      return makeRscResponse({
        success: true,
        invocationId: `ai_inv_img_${wfImg + 1}`,
        threadId: args[2]?.threadId || `ai_thread_img_${wfImg + 1}`,
        isPrivate: false,
      });
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      wfImg += 1;
      if (wfImg === 1) {
        return new Response(
          makeSseStream([
            { type: "text-delta", delta: "Stage-1 short reply" },
            {
              type: "data-invocation-summary",
              data: {
                credits: 0.002,
                finishReason: "stop",
                model: { provider: "bedrock", modelId: "claude-opus-5-6" },
                promptKey: "community/editor/conversation/route",
                totalUsage: { inputTokens: 300, outputTokens: 10 },
              },
            },
            { type: "finish", finishReason: "stop" },
            "data: [DONE]\n\n",
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      // Step 1 emits text-delta BEFORE Step 2 emits reasoning-delta -> buffered text must NOT be lost!
      return new Response(
        makeSseStream([
          { type: "text-delta", delta: "Step1 preface. " },
          { type: "reasoning-delta", delta: "Deep check" },
          { type: "reasoning-end" },
          { type: "text-delta", delta: "```rust\nfn main() {}\n```" },
          {
            type: "data-invocation-summary",
            data: {
              credits: 1.0,
              finishReason: "stop",
              model: { provider: "bedrock", modelId: "claude-opus-5-6" },
              promptKey: "community/editor/scene/route",
              totalUsage: { inputTokens: 25000, outputTokens: 40 },
            },
          },
          { type: "finish", finishReason: "stop" },
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    throw new Error(`Unexpected: ${u}`);
  };

  const hooksImg = await PascalWebAuthPlugin(
    { magpie: makeMockMagpie({ new_thread_per_session: true, strict_model_routing: true, include_thinking: true, tool_bridge: true }) },
    { _fetch: mockImg, projectId: "project_img", stage1RetryMs: 1 },
  );
  const loadedImg = await hooksImg.auth.loader(async () => ({ type: "api", key: "tok_img" }));
  const rImg = await loadedImg.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: true,
      tools: [{ name: "view_image", description: "View image", input_schema: { type: "object" } }],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_v1",
              content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: pngB64 } }],
            },
            { type: "text", text: "What error is in this screenshot?" },
          ],
        },
      ],
    }),
  });
  assert.equal(rImg.status, 200);
  const evsImg = await parseAnthropicSse(rImg);
  const txtImg = evsImg
    .filter((e) => e.data?.delta?.type === "text_delta")
    .map((e) => e.data.delta.text)
    .join("");
  assert.equal(uploadPrepCount, 1);
  assert.equal(retryAppendedParts.length, 2);
  // Both Attempt 0 AND Stage-1 Retry 1 attached the uploaded screenshot!
  assert.equal(retryAppendedParts[0].some((p) => p.type === "file" && p.url === "https://cdn.test/f_img1.png"), true);
  assert.equal(retryAppendedParts[1].some((p) => p.type === "file" && p.url === "https://cdn.test/f_img1.png"), true);
  // Step 1 preface emitted before reasoning-delta was preserved AND ```rust streamed cleanly!
  assert.equal(txtImg, "Step1 preface. ```rust\nfn main() {}\n```");

  // 4. Deleted cached project self-healing + multi-project stop-active
  let createdCount = 0;
  let project1Deleted = false;
  const stoppedProjects = [];

  const mockDel = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/projects") && init.method === "POST") {
      createdCount += 1;
      return makeRscResponse({ success: true, data: { id: `project_heal_${createdCount}` } });
    }
    if (u.includes("/api/projects")) {
      return Response.json({ projects: [{ id: "project_heal_2", name: "2026-12-30-132500-abc123" }] });
    }
    if (u.endsWith("/editor/project_heal_1") && init.method === "POST") {
      if (project1Deleted) {
        return new Response("Project not found", { status: 404 });
      }
      return makeRscResponse({ success: true, invocationId: "inv_h1", threadId: "thr_h1" });
    }
    if (u.endsWith("/editor/project_heal_2") && init.method === "POST") {
      const action = init.headers?.["Next-Action"];
      if (action === _internal.DEFAULT_SERVER_ACTIONS.loadProjectAiThreadHistory) {
        return makeRscResponse({
          success: true,
          threadId: "thr_h2",
          activeInvocation: { id: "inv_h2_stuck", workflowSegmentId: "seg_h2" },
        });
      }
      return makeRscResponse({ success: true, invocationId: "inv_h2", threadId: "thr_h2" });
    }
    if (u.endsWith("/api/ai/scene/workflow/stop")) {
      const body = JSON.parse(init.body);
      stoppedProjects.push(body.projectId);
      return Response.json({ ok: true });
    }
    if (u.endsWith("/api/ai/scene/workflow")) {
      const body = JSON.parse(init.body);
      return new Response(
        makeSseStream([
          { type: "text-delta", delta: `Served by ${body.projectId}` },
          {
            type: "data-invocation-summary",
            data: {
              credits: 0.1,
              finishReason: "stop",
              model: { provider: "bedrock", modelId: "claude-opus-5-6" },
              promptKey: "community/editor/scene/route",
              totalUsage: { inputTokens: 25000, outputTokens: 10 },
            },
          },
          { type: "finish", finishReason: "stop" },
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    throw new Error(`Unexpected: ${u}`);
  };

  const hooksDel = await PascalWebAuthPlugin(
    { magpie: makeMockMagpie({ project_per_conversation: true, new_thread_per_session: true }, true) },
    { _fetch: mockDel },
  );
  const authDel = { type: "api", key: "tok_del" };
  const loadedDel = await hooksDel.auth.loader(async () => authDel);

  const d1 = await loadedDel.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    headers: { "x-magpie-session": "sess-heal" },
    body: JSON.stringify({ model: "claude-opus-5-6", stream: false, messages: [{ role: "user", content: "First" }] }),
  });
  assert.equal((await d1.json()).content[0].text, "Served by project_heal_1");

  // Simulate user deleting project_heal_1 externally -> Turn 2 self-heals by creating project_heal_2!
  project1Deleted = true;
  const d2 = await loadedDel.fetch("https://editor.pascal.app/v1/messages", {
    method: "POST",
    headers: { "x-magpie-session": "sess-heal" },
    body: JSON.stringify({
      model: "claude-opus-5-6",
      stream: false,
      messages: [
        { role: "user", content: "First" },
        { role: "assistant", content: "Served by project_heal_1" },
        { role: "user", content: "Second after delete" },
      ],
    }),
  });
  assert.equal(d2.status, 200);
  assert.equal((await d2.json()).content[0].text, "Served by project_heal_2");
  assert.equal(createdCount, 2);

  // stop-active unlocks recent session project (project_heal_2)
  const stopRes = await hooksDel.auth.action(async () => authDel, null, { id: "stop-active" });
  assert.match(stopRes.message, /Cleared active invocation on project project_heal_2/);
  assert.deepEqual(stoppedProjects, ["project_heal_2"]);
});
