import { createEmptyProjectSceneGraph, makePascalId, sha256 } from "./protocol.mjs";

export const DEFAULT_SERVER_ACTIONS = {
  appendAiChatUserMessage: "703300c1704162841fb445ca85942ff6dc07df99ce",
  startNewProjectAiThread: "60fd67f59ec58e01ed6d81a55996e5edbaed871a5f",
  loadProjectAiThreadHistory: "6046d28417eb3dbe6844f06b4a60c1ebc60011d6e0",
  createProject: "4007d260842fea9cc6de1866a7ae58d429ce8ac904",
  deleteProject: "4088a6c584cbeadaf2ce5b0b805df17836caad6f96",
  readMyWorkspaceUsage: "40622309d7bd811715fd82abc1dea4d023f3bfc513",
  getMyCreditPools: "0072d4e22284affcd39987334d7d25c71134df498e",
};

const SERVER_REF_REGEX =
  /createServerReference\)\("([0-9a-f]{40})",[A-Za-z0-9_$]+\.callServer,void 0,[A-Za-z0-9_$]+\.findSourceMapURL,"([^"]+)"\)/g;

const CHUNK_URL_REGEX =
  /\/_next\/static\/(?:immutable\/)?chunks\/[A-Za-z0-9._-]+\.js(?:\?[^"'\\\s<>)]*)?/g;

const DEPLOYMENT_ID_REGEX = /\bdpl_[A-Za-z0-9_-]{8,}\b/;
const AUTO_PROJECT_NAME_REGEX = /^(?:chat:.+|\d{4}-\d{2}-\d{2}-\d{6}-[a-z0-9]{6})$/;

export function isAutoCreatedProjectName(name) {
  return AUTO_PROJECT_NAME_REGEX.test(String(name || "").trim());
}

export function makeWebHttpError(status, message, code = "") {
  const err = new Error(message);
  err.httpStatus = status;
  err.pascalCode = code;
  return err;
}

export function isRetryableTransientError(err) {
  if (!err) return false;
  const status = err.httpStatus || 0;
  if (status === 400 || status === 401 || status === 402 || status === 403 || status === 404) {
    return false;
  }
  const code = String(err.code || err.cause?.code || err.pascalCode || "").toUpperCase();
  const msg = String(err.message || "");
  if (
    /^(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/.test(
      code,
    )
  ) {
    return true;
  }
  if (status === 500 || status === 502 || status === 503 || status === 504 || status === 529) {
    return true;
  }
  if (status === 409 && /invocation is no longer active/i.test(msg)) {
    return true;
  }
  return /econnreset|etimedout|epipe|socket connection was closed|socket hang up|fetch failed|network error|terminated|stream was idle|resource usage could not be saved|temporarily unavailable|overloaded|upstream.*timeout|bad gateway|gateway timeout/i.test(
    msg,
  );
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function buildEditorRouterStateTree(projectId) {
  return encodeURIComponent(
    JSON.stringify([
      "",
      {
        children: [
          "editor",
          {
            children: [
              ["projectId", String(projectId || ""), "d"],
              { children: ["__PAGE__", {}] },
            ],
          },
        ],
      },
      null,
      null,
      true,
    ]),
  );
}

export function buildSettingsRouterStateTree() {
  return encodeURIComponent(
    JSON.stringify([
      "",
      {
        children: ["settings", { children: ["__PAGE__", {}] }],
      },
      null,
      null,
      true,
    ]),
  );
}

export function buildProjectsRouterStateTree() {
  return encodeURIComponent(
    JSON.stringify([
      "",
      {
        children: [
          "projects",
          { children: ["__PAGE__", {}, null, null, 0] },
          null,
          null,
          4,
        ],
      },
      null,
      null,
      24,
    ]),
  );
}

export function makeWebHeaders(origin, cookieHeader, extra = {}) {
  return {
    Cookie: cookieHeader,
    Origin: origin,
    Referer: `${origin}/`,
    ...extra,
  };
}

function isSignInRedirect(resp) {
  if (!resp || resp.status < 300 || resp.status >= 400) return false;
  const loc = String(resp.headers?.get?.("location") || "");
  return /sign-in|signin=1|\/login|www\.pascal\.app/i.test(loc);
}

const FLIGHT_LENGTH_PREFIX_TAGS = new Set([
  "T", // UTF-8 text chunk (byte-length prefixed, NOT newline terminated!)
  "b", // Binary blob
  "A", // ArrayBuffer
  "O", // Int8Array
  "o", // Uint8Array
  "U", // Uint8ClampedArray
  "S", // Int16Array
  "s", // Uint16Array
  "L", // Int32Array
  "l", // Uint32Array
  "G", // Float32Array
  "g", // Float64Array
  "M", // BigInt64Array
  "m", // BigUint64Array
  "V", // DataView
]);

function resolveFlightValue(val, rows, depth = 0) {
  if (depth > 16 || val === null || val === undefined) return val;

  if (typeof val === "string") {
    if (val === "$undefined") return undefined;
    if (val === "$NaN") return Number.NaN;
    if (val === "$Infinity") return Number.POSITIVE_INFINITY;
    if (val === "$-Infinity") return Number.NEGATIVE_INFINITY;
    if (val.startsWith("$$")) return val.slice(1);
    if (val.startsWith("$@")) {
      const targetId = val.slice(2);
      if (rows.has(targetId)) {
        return resolveFlightValue(rows.get(targetId), rows, depth + 1);
      }
      return val;
    }
    if (/^\$[0-9a-f]+$/i.test(val)) {
      const targetId = val.slice(1);
      if (rows.has(targetId)) {
        return resolveFlightValue(rows.get(targetId), rows, depth + 1);
      }
    }
    if (val.startsWith("$D")) {
      return val.slice(2);
    }
    return val;
  }

  if (Array.isArray(val)) {
    return val.map((item) => resolveFlightValue(item, rows, depth + 1));
  }

  if (typeof val === "object" && !Buffer.isBuffer(val) && !(val instanceof Uint8Array)) {
    if (val.__flightText !== undefined) return val.__flightText;
    if (val.__rscError) return val;
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = resolveFlightValue(v, rows, depth + 1);
    }
    return out;
  }

  return val;
}

/**
 * Byte-accurate parser for Next.js React Flight (`text/x-component`) Server Action responses.
 * Properly handles byte-length-prefixed `T<hexByteLen>,<raw UTF-8 bytes>` chunks (which contain
 * arbitrary newlines and are NOT newline-terminated before the next row ID!), as well as
 * line-delimited JSON / error rows and recursive `$@<id>` / `$<id>` references.
 */
export function parseRscActionResponse(rawInput) {
  const buf = Buffer.isBuffer(rawInput)
    ? rawInput
    : rawInput instanceof Uint8Array
      ? Buffer.from(rawInput.buffer, rawInput.byteOffset, rawInput.byteLength)
      : Buffer.from(String(rawInput ?? ""), "utf8");

  if (buf.length === 0) return null;

  const rows = new Map();
  let pos = 0;

  while (pos < buf.length) {
    // Skip any leading CR/LF separators between rows
    while (pos < buf.length && (buf[pos] === 0x0a || buf[pos] === 0x0d)) {
      pos += 1;
    }
    if (pos >= buf.length) break;

    const colonIdx = buf.indexOf(0x3a, pos); // ':'
    if (colonIdx <= pos) {
      // Malformed / non-Flight line: skip to next newline
      const nl = buf.indexOf(0x0a, pos);
      pos = nl === -1 ? buf.length : nl + 1;
      continue;
    }

    const rowId = buf.subarray(pos, colonIdx).toString("utf8").trim();
    const afterColon = colonIdx + 1;
    if (!rowId || !/^[0-9a-f]+$/i.test(rowId)) {
      const nl = buf.indexOf(0x0a, pos);
      pos = nl === -1 ? buf.length : nl + 1;
      continue;
    }

    if (afterColon >= buf.length) break;

    // Check for byte-length-prefixed Flight row: `<id>:<tag><hexByteLen>,<N exact bytes>`
    const tagChar = String.fromCharCode(buf[afterColon]);
    let handledLengthPrefixed = false;
    if (FLIGHT_LENGTH_PREFIX_TAGS.has(tagChar)) {
      const commaIdx = buf.indexOf(0x2c, afterColon + 1); // ','
      if (commaIdx > afterColon + 1 && commaIdx - afterColon <= 18) {
        const hexLen = buf.subarray(afterColon + 1, commaIdx).toString("ascii");
        if (/^[0-9a-f]+$/i.test(hexLen)) {
          const byteLen = Number.parseInt(hexLen, 16);
          if (Number.isSafeInteger(byteLen) && byteLen >= 0) {
            const dataStart = commaIdx + 1;
            if (dataStart + byteLen > buf.length) {
              throw makeWebHttpError(
                502,
                `Truncated React Flight frame (expected ${byteLen} bytes, got ${buf.length - dataStart})`,
                "truncated_flight",
              );
            }
            const dataEnd = dataStart + byteLen;
            const slice = buf.subarray(dataStart, dataEnd);
            rows.set(rowId, tagChar === "T" ? { __flightText: slice.toString("utf8") } : slice);
            pos = dataEnd;
            handledLengthPrefixed = true;
          }
        }
      }
    }

    if (handledLengthPrefixed) continue;

    // Standard newline-delimited Flight row
    const nlIdx = buf.indexOf(0x0a, afterColon);
    const lineEnd = nlIdx === -1 ? buf.length : nlIdx;
    const payload = buf.subarray(afterColon, lineEnd).toString("utf8").replace(/\r$/, "");
    pos = nlIdx === -1 ? buf.length : nlIdx + 1;

    if (payload.startsWith("E{")) {
      let errObj = null;
      try {
        errObj = JSON.parse(payload.slice(1));
      } catch {}
      rows.set(rowId, { __rscError: true, error: errObj || { message: payload.slice(1) } });
      continue;
    }

    try {
      rows.set(rowId, JSON.parse(payload));
    } catch {
      rows.set(rowId, payload);
    }
  }

  if (rows.size === 0) {
    try {
      return JSON.parse(buf.toString("utf8").trim());
    } catch {
      return null;
    }
  }

  const root = rows.get("0");
  let target = root;
  if (root && typeof root === "object" && !Array.isArray(root) && typeof root.a === "string") {
    target = root.a;
  } else if (rows.has("1") && (root === undefined || (typeof root === "object" && root !== null && "a" in root))) {
    target = rows.get("1");
  }

  const resolved = resolveFlightValue(target, rows, 0);

  if (resolved?.__rscError) {
    const msg =
      resolved.error?.message ||
      (resolved.error?.digest ? `Server Action failed (digest: ${resolved.error.digest})` : "Server Action failed");
    const err = makeWebHttpError(500, msg, "rsc_action_error");
    err.rscDigest = resolved.error?.digest || "";
    throw err;
  }

  return resolved;
}

export function extractServerReferencesFromJs(jsSource) {
  const found = {};
  if (!jsSource) return found;
  SERVER_REF_REGEX.lastIndex = 0;
  let match;
  while ((match = SERVER_REF_REGEX.exec(jsSource)) !== null) {
    const [, hash, name] = match;
    if (hash && name) {
      found[name] = hash;
    }
  }
  return found;
}

export function extractChunkUrlsAndDeployment(html) {
  const text = String(html || "");
  const deployMatch = text.match(DEPLOYMENT_ID_REGEX);
  const deploymentId = deployMatch ? deployMatch[0] : "";

  const chunks = [];
  const seen = new Set();
  CHUNK_URL_REGEX.lastIndex = 0;
  let match;
  while ((match = CHUNK_URL_REGEX.exec(text)) !== null) {
    const cleanUrl = match[0].replace(/\\u0026/g, "&").replace(/&amp;/g, "&");
    if (!seen.has(cleanUrl)) {
      seen.add(cleanUrl);
      chunks.push(cleanUrl);
    }
  }
  return { deploymentId, chunks };
}

async function fetchWithTransientRetry(url, init, upstreamFetch, signal, maxRetries = 1) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const resp = await upstreamFetch(url, init);
      if (
        attempt < maxRetries &&
        !signal?.aborted &&
        (resp.status === 502 || resp.status === 503 || resp.status === 504)
      ) {
        await resp.body?.cancel().catch(() => {});
        await sleep(300 * (attempt + 1), signal);
        continue;
      }
      return resp;
    } catch (err) {
      if (attempt < maxRetries && !signal?.aborted && isRetryableTransientError(err)) {
        await sleep(300 * (attempt + 1), signal);
        continue;
      }
      throw err;
    }
  }
}

export async function getWebSession(origin, cookieHeader, signal, upstreamFetch = globalThis.fetch) {
  const resp = await fetchWithTransientRetry(
    `${origin}/api/auth/get-session?disableCookieCache=true`,
    {
      method: "GET",
      headers: makeWebHeaders(origin, cookieHeader, { Accept: "application/json" }),
      redirect: "manual",
      signal,
    },
    upstreamFetch,
    signal,
  );

  if (resp.status === 401 || isSignInRedirect(resp)) {
    await resp.body?.cancel().catch(() => {});
    throw makeWebHttpError(
      401,
      "Pascal Web session expired or invalid. Copy a fresh Cookie from https://editor.pascal.app/.",
      "session_expired",
    );
  }
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw makeWebHttpError(
      resp.status,
      `Failed to verify Pascal Web session (HTTP ${resp.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
    );
  }

  const data = await resp.json().catch(() => null);
  if (!data || !data.session || !data.user) {
    throw makeWebHttpError(
      401,
      "Not signed in on Pascal Web (get-session returned null). Copy a fresh Cookie from https://editor.pascal.app/.",
      "session_expired",
    );
  }
  return data;
}

export async function getWebCredits(
  origin,
  cookieHeader,
  { projectId = "", organizationId = "" } = {},
  signal,
  upstreamFetch = globalThis.fetch,
) {
  const params = new URLSearchParams();
  if (projectId) params.set("projectId", projectId);
  if (organizationId) params.set("organizationId", organizationId);
  const qs = params.toString();
  const resp = await fetchWithTransientRetry(
    `${origin}/api/credits${qs ? `?${qs}` : ""}`,
    {
      method: "GET",
      headers: makeWebHeaders(origin, cookieHeader, { Accept: "application/json" }),
      redirect: "manual",
      signal,
    },
    upstreamFetch,
    signal,
  );

  if (resp.status === 401 || isSignInRedirect(resp)) {
    await resp.body?.cancel().catch(() => {});
    throw makeWebHttpError(401, "Pascal Web session expired (HTTP 401 on /api/credits).", "session_expired");
  }
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw makeWebHttpError(
      resp.status,
      `Failed to query Pascal credits (HTTP ${resp.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
    );
  }
  return resp.json();
}

export async function listWebProjects(origin, cookieHeader, signal, upstreamFetch = globalThis.fetch) {
  const allProjects = [];
  const seenIds = new Set();
  const seenCursors = new Set();
  let cursor = "";
  let firstPageOk = false;

  for (let page = 0; page < 10; page++) {
    const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    const resp = await fetchWithTransientRetry(
      `${origin}/api/projects${qs}`,
      {
        method: "GET",
        headers: makeWebHeaders(origin, cookieHeader, { Accept: "application/json" }),
        redirect: "manual",
        signal,
      },
      upstreamFetch,
      signal,
      page === 0 ? 1 : 0,
    );
    if (resp.status === 401 || isSignInRedirect(resp)) {
      await resp.body?.cancel().catch(() => {});
      throw makeWebHttpError(401, "Pascal Web session expired (HTTP 401 on /api/projects).", "session_expired");
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      break;
    }
    const data = await resp.json().catch(() => null);
    if (!Array.isArray(data?.projects)) {
      break;
    }
    firstPageOk = true;
    for (const p of data.projects) {
      const pid = p?.projectId || p?.id || "";
      if (pid && seenIds.has(pid)) continue;
      if (pid) seenIds.add(pid);
      allProjects.push(p);
    }
    const next = typeof data.nextCursor === "string" ? data.nextCursor.trim() : "";
    if (!next || seenCursors.has(next) || data.projects.length === 0) {
      break;
    }
    seenCursors.add(next);
    cursor = next;
  }

  if (firstPageOk) {
    return allProjects;
  }

  // Fallback to /api/scenes
  const sceneResp = await fetchWithTransientRetry(
    `${origin}/api/scenes?limit=200`,
    {
      method: "GET",
      headers: makeWebHeaders(origin, cookieHeader, { Accept: "application/json" }),
      redirect: "manual",
      signal,
    },
    upstreamFetch,
    signal,
  );
  if (sceneResp.status === 401 || isSignInRedirect(sceneResp)) {
    await sceneResp.body?.cancel().catch(() => {});
    throw makeWebHttpError(401, "Pascal Web session expired (HTTP 401 on /api/scenes).", "session_expired");
  }
  if (!sceneResp.ok) {
    const text = await sceneResp.text().catch(() => "");
    throw makeWebHttpError(
      sceneResp.status,
      `Failed to list Pascal projects (HTTP ${sceneResp.status})${text ? `: ${text.slice(0, 200)}` : ""}`,
    );
  }
  const sceneData = await sceneResp.json().catch(() => ({}));
  return Array.isArray(sceneData?.scenes) ? sceneData.scenes : [];
}

export async function listWebAiModels(origin, cookieHeader, signal, upstreamFetch = globalThis.fetch) {
  const resp = await upstreamFetch(`${origin}/api/ai/models`, {
    method: "GET",
    headers: makeWebHeaders(origin, cookieHeader, { Accept: "application/json" }),
    redirect: "manual",
    signal,
  });
  if (!resp.ok) return [];
  const data = await resp.json().catch(() => null);
  return Array.isArray(data?.settings) ? data.settings : [];
}

export async function uploadWebChatAttachment(
  origin,
  cookieHeader,
  projectId,
  attachment,
  signal,
  upstreamFetch = globalThis.fetch,
) {
  const { filename, mediaType, buffer, kind = "image" } = attachment;
  const uploadType = kind === "document" || mediaType === "application/pdf" ? "document" : "image";

  const prepResp = await upstreamFetch(
    `${origin}/api/projects/${encodeURIComponent(projectId)}/files/uploads`,
    {
      method: "POST",
      headers: makeWebHeaders(origin, cookieHeader, {
        "Content-Type": "application/json",
        Accept: "application/json",
      }),
      body: JSON.stringify({
        name: filename,
        mimeType: mediaType,
        size: buffer.length,
        type: uploadType,
        source: "ai_chat",
      }),
      redirect: "manual",
      signal,
    },
  );
  if (prepResp.status === 401 || isSignInRedirect(prepResp)) {
    await prepResp.body?.cancel().catch(() => {});
    throw makeWebHttpError(401, "Pascal Web session expired during attachment upload.", "session_expired");
  }
  if (!prepResp.ok) {
    const errText = await prepResp.text().catch(() => "");
    throw makeWebHttpError(
      prepResp.status,
      `Prepare attachment upload failed (HTTP ${prepResp.status}): ${errText.slice(0, 200)}`,
    );
  }
  const prep = await prepResp.json();
  if (!prep?.id || !prep?.signedUrl || !prep?.storageKey) {
    throw new Error("Prepare attachment upload missing id/signedUrl/storageKey");
  }

  const putResp = await upstreamFetch(prep.signedUrl, {
    method: "PUT",
    headers: { "Content-Type": mediaType },
    body: buffer,
    signal,
  });
  if (!putResp.ok) {
    const errText = await putResp.text().catch(() => "");
    throw makeWebHttpError(
      putResp.status,
      `Upload attachment bytes failed (HTTP ${putResp.status}): ${errText.slice(0, 200)}`,
    );
  }
  await putResp.body?.cancel().catch(() => {});

  const regResp = await upstreamFetch(
    `${origin}/api/projects/${encodeURIComponent(projectId)}/files/uploads`,
    {
      method: "PUT",
      headers: makeWebHeaders(origin, cookieHeader, {
        "Content-Type": "application/json",
        Accept: "application/json",
      }),
      body: JSON.stringify({
        id: prep.id,
        storageKey: prep.storageKey,
        name: filename,
        mimeType: mediaType,
        size: buffer.length,
        type: uploadType,
        source: "ai_chat",
      }),
      redirect: "manual",
      signal,
    },
  );
  if (regResp.status === 401 || isSignInRedirect(regResp)) {
    await regResp.body?.cancel().catch(() => {});
    throw makeWebHttpError(401, "Pascal Web session expired registering attachment upload.", "session_expired");
  }
  if (!regResp.ok) {
    const errText = await regResp.text().catch(() => "");
    throw makeWebHttpError(
      regResp.status,
      `Register attachment upload failed (HTTP ${regResp.status}): ${errText.slice(0, 200)}`,
    );
  }
  const reg = await regResp.json().catch(() => ({}));
  const url = reg?.file?.url || reg?.url || "";
  if (!url) {
    throw new Error("Register attachment upload returned no file URL");
  }
  return {
    id: prep.id,
    bucket: "project-assets",
    filename,
    mediaType,
    sizeBytes: buffer.length,
    storageKey: prep.storageKey,
    uploadedAt: new Date().toISOString(),
    url,
  };
}

export async function stopWorkflowRun(
  origin,
  cookieHeader,
  { projectId, threadId, invocationId, segmentId, reason = "user_stop" },
  log,
  upstreamFetch = globalThis.fetch,
) {
  if (!projectId || !threadId) return false;
  try {
    const resp = await upstreamFetch(`${origin}/api/ai/scene/workflow/stop`, {
      method: "POST",
      headers: makeWebHeaders(origin, cookieHeader, {
        "Content-Type": "application/json",
        Referer: `${origin}/editor/${encodeURIComponent(projectId)}`,
      }),
      body: JSON.stringify({
        ...(invocationId ? { invocationId } : {}),
        message: null,
        projectId,
        reason,
        ...(segmentId ? { segmentId } : {}),
        threadId,
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
    await resp.body?.cancel().catch(() => {});
    log?.("info", "Stopped in-flight Pascal Web workflow", {
      projectId,
      threadId,
      invocationId,
      status: resp.status,
    });
    return resp.ok;
  } catch (err) {
    log?.("warn", "Failed to stop Pascal Web workflow", {
      projectId,
      threadId,
      error: err?.message || String(err),
    });
    return false;
  }
}

export class PascalWebRuntimeState {
  constructor(log = () => {}, ledger = null) {
    this.log = log;
    this.ledger = ledger;
    // key: `${origin}|${cookieHash}` -> { projectId, email, userId, checkedAt }
    this.accountCache = new Map();
    // key: origin -> { actions: Record<string,string>, deploymentId: string, discoveredAt: number }
    this.actionRegistry = new Map();
    // key: `${origin}|${pageKind}` -> Promise
    this.discoveryInFlight = new Map();
    // key: threadKey -> { threadId, projectId, sessionId, isPrivate, lastMsgCount, prevUserCount, prevUserHash, toolsHash }
    this.threadCache = new Map();
    if (ledger?.threads) {
      for (const [k, v] of ledger.threads.entries()) {
        this.threadCache.set(k, v);
      }
    }
    // key: `${origin}|${cookieHash}|${sessionKey}` -> { projectId, projectName, createdAt }
    this.sessionProjectCache = new Map();
    if (ledger?.sessionProjects) {
      for (const [k, v] of ledger.sessionProjects.entries()) {
        this.sessionProjectCache.set(k, v);
      }
    }
    this.sessionProjectInFlight = new Map();
    // Active tasks & per-project async locks to avoid concurrent AI_BUSY collisions
    this.inFlightTasks = new Set();
    this.projectLocks = new Map();
  }

  async acquireProjectLock(origin, cookieHash, projectId, signal) {
    const lockKey = `${origin}|${cookieHash}|${projectId}`;
    const prev = this.projectLocks.get(lockKey) || Promise.resolve();
    let release;
    const mine = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => mine);
    this.projectLocks.set(lockKey, tail);

    try {
      if (signal) {
        if (signal.aborted) throw new Error("aborted");
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(new Error("aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
          prev.then(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      } else {
        await prev;
      }
    } catch (err) {
      release();
      if (this.projectLocks.get(lockKey) === tail) {
        this.projectLocks.delete(lockKey);
      }
      throw err;
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
      if (this.projectLocks.get(lockKey) === tail) {
        this.projectLocks.delete(lockKey);
      }
    };
  }

  getOriginActionState(origin) {
    let entry = this.actionRegistry.get(origin);
    if (!entry) {
      entry = {
        actions: { ...DEFAULT_SERVER_ACTIONS },
        deploymentId: "",
        discoveredAt: 0,
      };
      this.actionRegistry.set(origin, entry);
    }
    return entry;
  }

  clearOriginActions(origin) {
    this.actionRegistry.delete(origin);
  }

  async discoverServerActions({
    origin,
    cookieHeader,
    pagePath,
    wantedActions = [],
    signal,
    upstreamFetch = globalThis.fetch,
  }) {
    const pageKind = pagePath.startsWith("/settings")
      ? "settings"
      : pagePath.startsWith("/projects")
        ? "projects"
        : "editor";
    const key = `${origin}|${pageKind}`;
    let pending = this.discoveryInFlight.get(key);
    if (!pending) {
      pending = (async () => {
        const entry = this.getOriginActionState(origin);
        const pageUrl = `${origin}${pagePath}`;
        const htmlResp = await upstreamFetch(pageUrl, {
          method: "GET",
          headers: makeWebHeaders(origin, cookieHeader, {
            Accept: "text/html,application/xhtml+xml",
          }),
          redirect: "manual",
          signal,
        });
        if (htmlResp.status === 401 || isSignInRedirect(htmlResp)) {
          throw makeWebHttpError(
            401,
            "Pascal Web session expired while discovering editor actions.",
            "session_expired",
          );
        }
        if (!htmlResp.ok) {
          throw makeWebHttpError(htmlResp.status, `Failed to load ${pagePath} (HTTP ${htmlResp.status})`);
        }
        const html = await htmlResp.text();
        const headerDeploy = htmlResp.headers?.get?.("x-deployment-id") || "";
        const { deploymentId, chunks } = extractChunkUrlsAndDeployment(html);
        if (headerDeploy || deploymentId) {
          entry.deploymentId = headerDeploy || deploymentId;
        }

        const remaining = new Set(wantedActions);
        const batchSize = 6;
        for (let i = 0; i < chunks.length; i += batchSize) {
          if (remaining.size === 0 && wantedActions.length > 0) break;
          const batch = chunks.slice(i, i + batchSize);
          await Promise.all(
            batch.map(async (chunkPath) => {
              try {
                const chunkResp = await upstreamFetch(`${origin}${chunkPath}`, {
                  method: "GET",
                  headers: { Accept: "*/*", Referer: pageUrl },
                  signal,
                });
                if (!chunkResp.ok) return;
                const js = await chunkResp.text();
                const refs = extractServerReferencesFromJs(js);
                for (const [name, hash] of Object.entries(refs)) {
                  entry.actions[name] = hash;
                  remaining.delete(name);
                }
              } catch {}
            }),
          );
        }

        entry.discoveredAt = Date.now();
        this.log("info", "Discovered Pascal Web Server Action hashes", {
          pageKind,
          deploymentId: entry.deploymentId || null,
          found: Object.keys(entry.actions).length,
          chunksScanned: chunks.length,
        });
        return entry;
      })().finally(() => {
        this.discoveryInFlight.delete(key);
      });
      this.discoveryInFlight.set(key, pending);
    }
    return pending;
  }

  async invokeServerAction({
    origin,
    cookieHeader,
    pagePath,
    routerStateTree,
    actionName,
    args,
    retryDelayMs = 600,
    signal,
    upstreamFetch = globalThis.fetch,
  }) {
    const entry = this.getOriginActionState(origin);
    if (!entry.actions[actionName]) {
      await this.discoverServerActions({
        origin,
        cookieHeader,
        pagePath,
        wantedActions: [actionName],
        signal,
        upstreamFetch,
      });
    }

    const doCallOnce = async () => {
      const cur = this.getOriginActionState(origin);
      const hash = cur.actions[actionName];
      if (!hash) {
        throw makeWebHttpError(502, `Could not resolve Pascal Server Action hash for ${actionName}`);
      }
      const resp = await upstreamFetch(`${origin}${pagePath}`, {
        method: "POST",
        headers: makeWebHeaders(origin, cookieHeader, {
          Accept: "text/x-component",
          "Content-Type": "text/plain;charset=UTF-8",
          "Next-Action": hash,
          "Next-Router-State-Tree": routerStateTree,
          Referer: `${origin}${pagePath}`,
          ...(cur.deploymentId ? { "x-deployment-id": cur.deploymentId } : {}),
        }),
        body: JSON.stringify(args),
        redirect: "manual",
        signal,
      });

      if (resp.status === 401 || isSignInRedirect(resp)) {
        throw makeWebHttpError(
          401,
          "Pascal Web session expired during Server Action call. Refresh your browser Cookie.",
          "session_expired",
        );
      }

      const respDeploy = resp.headers?.get?.("x-deployment-id") || "";
      if (respDeploy && respDeploy !== cur.deploymentId) {
        cur.deploymentId = respDeploy;
      }

      const rawBuf = Buffer.from(await resp.arrayBuffer().catch(() => new ArrayBuffer(0)));
      const rawText = rawBuf.toString("utf8");
      const ct = String(resp.headers?.get?.("content-type") || "").toLowerCase();
      const looksMissingProjectBody = /project\s+not\s+found|project_not_found/i.test(rawText);
      const looksStaleAction =
        !looksMissingProjectBody &&
        (resp.status === 404 ||
          resp.status === 405 ||
          /failed to find server action|server action.*not found|invalid server action/i.test(rawText) ||
          (resp.ok && ct.includes("text/html")));

      if (looksStaleAction) {
        const err = makeWebHttpError(resp.status || 404, `Stale Server Action ${actionName}`, "stale_server_action");
        err.isStaleAction = true;
        throw err;
      }
      if (!resp.ok) {
        throw makeWebHttpError(
          resp.status,
          `Pascal Server Action ${actionName} failed (HTTP ${resp.status}): ${rawText.slice(0, 260)}`,
        );
      }

      const parsed = parseRscActionResponse(rawBuf);
      if (parsed === null) {
        const err = makeWebHttpError(502, `Empty/unparseable Server Action response for ${actionName}`);
        err.isStaleAction = true;
        throw err;
      }
      return parsed;
    };

    const doCall = async () => {
      const maxNetRetries = 2;
      for (let attempt = 0; attempt <= maxNetRetries; attempt++) {
        try {
          return await doCallOnce();
        } catch (err) {
          const isNetOrGateway =
            !err?.isStaleAction &&
            !signal?.aborted &&
            (err?.httpStatus === 502 ||
              err?.httpStatus === 503 ||
              err?.httpStatus === 504 ||
              (!err?.httpStatus && isRetryableTransientError(err)));
          if (isNetOrGateway && attempt < maxNetRetries) {
            this.log("warn", "Transient error on Pascal Server Action; retrying", {
              actionName,
              attempt: attempt + 1,
              error: err?.message || String(err),
            });
            if (retryDelayMs > 0) {
              await sleep(retryDelayMs * (attempt + 1), signal);
            }
            continue;
          }
          throw err;
        }
      }
    };

    try {
      return await doCall();
    } catch (err) {
      const before = this.getOriginActionState(origin);
      const prevHash = before.actions[actionName] || "";
      const prevDeploy = before.deploymentId || "";
      const shouldTryDiscover =
        Boolean(err?.isStaleAction) ||
        /failed to find server action|invalid server action|server action(?:\s+\S+)?\s+not found/i.test(
          err?.message || "",
        ) ||
        (before.discoveredAt === 0 && (err?.httpStatus === 500 || err?.pascalCode === "rsc_action_error"));

      if (shouldTryDiscover && err?.httpStatus !== 401) {
        this.log("warn", "Pascal Server Action hash appears stale; refreshing from live chunks", {
          actionName,
          error: err.message,
        });
        const refreshed = await this.discoverServerActions({
          origin,
          cookieHeader,
          pagePath,
          wantedActions: [actionName],
          signal,
          upstreamFetch,
        });
        const changed =
          refreshed.actions[actionName] !== prevHash || refreshed.deploymentId !== prevDeploy;
        if (err?.isStaleAction || changed) {
          return doCall();
        }
      }
      throw err;
    }
  }

  async createWebProject({
    origin,
    cookieHeader,
    name,
    isPrivate = true,
    sceneGraph = null,
    signal,
    upstreamFetch = globalThis.fetch,
  }) {
    const graph = sceneGraph || createEmptyProjectSceneGraph();
    const res = await this.invokeServerAction({
      origin,
      cookieHeader,
      pagePath: "/projects",
      routerStateTree: buildProjectsRouterStateTree(),
      actionName: "createProject",
      args: [
        {
          name: String(name || "Untitled project").slice(0, 80),
          isPrivate: Boolean(isPrivate),
          sceneGraph: graph,
        },
      ],
      signal,
      upstreamFetch,
    });
    const projectId = res?.data?.id || res?.data?.projectId || "";
    if (!res?.success || !projectId) {
      throw makeWebHttpError(
        502,
        `createProject failed: ${res?.error || JSON.stringify(res).slice(0, 220)}`,
      );
    }
    this.log("info", "Created new Pascal Web project for conversation", {
      projectId,
      name,
      isPrivate: Boolean(isPrivate),
    });
    return { projectId, name, data: res.data };
  }

  async deleteWebProject({
    origin,
    cookieHeader,
    projectId,
    signal,
    upstreamFetch = globalThis.fetch,
  }) {
    const res = await this.invokeServerAction({
      origin,
      cookieHeader,
      pagePath: "/projects",
      routerStateTree: buildProjectsRouterStateTree(),
      actionName: "deleteProject",
      args: [projectId],
      signal,
      upstreamFetch,
    });
    if (!res?.success) {
      throw makeWebHttpError(
        502,
        `deleteProject(${projectId}) failed: ${res?.error || JSON.stringify(res).slice(0, 220)}`,
      );
    }
    return true;
  }

  async cleanupAutoCreatedProjects({
    origin,
    cookieHeader,
    keepRecent = 3,
    signal,
    upstreamFetch = globalThis.fetch,
  }) {
    const projects = await listWebProjects(origin, cookieHeader, signal, upstreamFetch);
    const autoProjects = projects
      .filter((p) => isAutoCreatedProjectName(p?.name))
      .sort((a, b) => {
        const ta = Date.parse(a?.updatedAt || a?.createdAt || 0) || 0;
        const tb = Date.parse(b?.updatedAt || b?.createdAt || 0) || 0;
        return tb - ta;
      });

    const keepCount = Math.max(0, Math.floor(Number(keepRecent) || 0));
    const toDelete = autoProjects.slice(keepCount);
    const deleted = [];
    const failed = [];

    for (const p of toDelete) {
      const pid = p?.projectId || p?.id || "";
      if (!pid) continue;
      try {
        await this.deleteWebProject({ origin, cookieHeader, projectId: pid, signal, upstreamFetch });
        deleted.push(pid);
        for (const [k, v] of [...this.sessionProjectCache.entries()]) {
          if (v?.projectId === pid) {
            this.deleteCachedSessionProject(k);
          }
        }
      } catch (err) {
        failed.push({ projectId: pid, error: err?.message || String(err) });
      }
    }

    return {
      totalAuto: autoProjects.length,
      kept: Math.min(keepCount, autoProjects.length),
      deleted,
      failed,
    };
  }

  async resolveOrCreateConversationProject({
    origin,
    cookieHeader,
    sessionKey,
    projectName,
    headers,
    accountDefaults = {},
    createNewPerConversation = true,
    signal,
    upstreamFetch = globalThis.fetch,
  }) {
    const hdrProject = String(headers?.get?.("x-pascal-project") || "").trim();
    if (hdrProject) {
      return { projectId: hdrProject, projectName: null, created: false, isExplicitHeader: true };
    }

    if (!createNewPerConversation) {
      const pid = await this.resolveProjectId({
        origin,
        cookieHeader,
        headers,
        accountDefaults,
        signal,
        upstreamFetch,
      });
      return { projectId: pid, projectName: null, created: false, isExplicitHeader: false };
    }

    const cookieHash = sha256(cookieHeader);
    const cacheKey = `${origin}|${cookieHash}|${sessionKey}`;
    const cached = this.getCachedSessionProject(cacheKey);
    if (cached?.projectId) {
      return {
        projectId: cached.projectId,
        projectName: cached.projectName || null,
        created: false,
        isExplicitHeader: false,
      };
    }

    let pending = this.sessionProjectInFlight.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        try {
          const created = await this.createWebProject({
            origin,
            cookieHeader,
            name: projectName,
            isPrivate: true,
            signal,
            upstreamFetch,
          });
          const entry = {
            projectId: created.projectId,
            projectName: created.name,
            createdAt: Date.now(),
          };
          this.setCachedSessionProject(cacheKey, entry);
          return {
            projectId: created.projectId,
            projectName: created.name,
            created: true,
            isExplicitHeader: false,
          };
        } catch (err) {
          if (err?.httpStatus === 401 || signal?.aborted) throw err;
          this.log("warn", "Failed creating dedicated project for conversation; falling back to existing project", {
            projectName,
            error: err?.message || String(err),
          });
          const fallbackPid = await this.resolveProjectId({
            origin,
            cookieHeader,
            headers,
            accountDefaults,
            signal,
            upstreamFetch,
          });
          return {
            projectId: fallbackPid,
            projectName: null,
            created: false,
            isExplicitHeader: false,
          };
        }
      })().finally(() => {
        this.sessionProjectInFlight.delete(cacheKey);
      });
      this.sessionProjectInFlight.set(cacheKey, pending);
    }
    return pending;
  }

  getCachedSessionProject(cacheKey) {
    return this.sessionProjectCache.get(cacheKey) ?? this.ledger?.getSessionProject?.(cacheKey);
  }

  setCachedSessionProject(cacheKey, value) {
    if (!cacheKey || !value?.projectId) return;
    this.sessionProjectCache.delete(cacheKey);
    this.sessionProjectCache.set(cacheKey, value);
    while (this.sessionProjectCache.size > 256) {
      const oldest = this.sessionProjectCache.keys().next().value;
      this.sessionProjectCache.delete(oldest);
    }
    this.ledger?.setSessionProject?.(cacheKey, value);
  }

  deleteCachedSessionProject(cacheKey) {
    if (!cacheKey) return;
    this.sessionProjectCache.delete(cacheKey);
    this.ledger?.deleteSessionProject?.(cacheKey);
  }

  invalidateCachedProject(origin, cookieHash, projectId) {
    if (!projectId) return;
    const acctKey = `${origin}|${cookieHash}`;
    const acct = this.accountCache.get(acctKey);
    if (acct?.projectId === projectId) {
      this.accountCache.delete(acctKey);
    }
    for (const [k, v] of [...this.sessionProjectCache.entries()]) {
      if (v?.projectId === projectId) {
        this.deleteCachedSessionProject(k);
      }
    }
    for (const [k, v] of [...this.threadCache.entries()]) {
      if (v?.projectId === projectId) {
        this.deleteCachedThread(k);
      }
    }
  }

  getRecentProjectIds(origin, cookieHash, limit = 5) {
    const prefix = `${origin}|${cookieHash}|`;
    const entries = [];
    for (const [k, v] of this.sessionProjectCache.entries()) {
      if (k.startsWith(prefix) && v?.projectId) {
        entries.push({ projectId: v.projectId, ts: v.updatedAt || v.createdAt || 0 });
      }
    }
    entries.sort((a, b) => b.ts - a.ts);
    const out = [];
    for (const e of entries) {
      if (!out.includes(e.projectId)) out.push(e.projectId);
      if (out.length >= limit) break;
    }
    return out;
  }

  async resolveProjectId({
    origin,
    cookieHeader,
    headers,
    accountDefaults = {},
    signal,
    upstreamFetch = globalThis.fetch,
  }) {
    const hdrProject = String(headers?.get?.("x-pascal-project") || "").trim();
    if (hdrProject) return hdrProject;

    if (accountDefaults.projectId) return accountDefaults.projectId;

    const cacheKey = `${origin}|${sha256(cookieHeader)}`;
    const cached = this.accountCache.get(cacheKey);
    if (cached?.projectId) return cached.projectId;

    const projects = await listWebProjects(origin, cookieHeader, signal, upstreamFetch);
    const chosen =
      projects.find((p) => /^(?:magpie|cc|scratch):/i.test(String(p?.name || "").trim())) || projects[0];
    const pid = chosen?.projectId || chosen?.id || "";
    if (!pid) {
      throw makeWebHttpError(
        400,
        "No Pascal project found in your account. Open https://editor.pascal.app/ and create at least one project first.",
      );
    }

    this.accountCache.set(cacheKey, { ...(cached || {}), projectId: pid, checkedAt: Date.now() });
    return pid;
  }

  async loadProjectAiThreadHistory({
    origin,
    cookieHeader,
    projectId,
    threadId = null,
    signal,
    upstreamFetch = globalThis.fetch,
  }) {
    return this.invokeServerAction({
      origin,
      cookieHeader,
      pagePath: `/editor/${encodeURIComponent(projectId)}`,
      routerStateTree: buildEditorRouterStateTree(projectId),
      actionName: "loadProjectAiThreadHistory",
      args: [projectId, { threadId: threadId || null }],
      signal,
      upstreamFetch,
    });
  }

  async clearBusyProjectInvocation({
    origin,
    cookieHeader,
    projectId,
    threadId = null,
    signal,
    upstreamFetch = globalThis.fetch,
  }) {
    const loadHist = async (tid) => {
      try {
        return await this.loadProjectAiThreadHistory({
          origin,
          cookieHeader,
          projectId,
          threadId: tid,
          signal,
          upstreamFetch,
        });
      } catch (err) {
        this.log("warn", "loadProjectAiThreadHistory failed while inspecting AI_BUSY lock", {
          projectId,
          threadId: tid || null,
          error: err?.message || String(err),
        });
        return null;
      }
    };

    let hist = await loadHist(threadId);
    // If inspecting a specific threadId found no activeInvocation, also inspect the project's
    // latest thread (`threadId: null`) because AI_BUSY can be held by a different thread!
    if (!hist?.activeInvocation && threadId) {
      const latestHist = await loadHist(null);
      if (latestHist?.activeInvocation || !hist) {
        hist = latestHist;
      }
    }

    if (!hist) {
      return { cleared: false, reason: "history_unavailable" };
    }

    const active = hist?.activeInvocation || null;
    if (!active) {
      return { cleared: false, reason: "no_active_invocation", activeInvocation: null };
    }

    const resolvedThreadId = active.threadId || hist?.threadId || threadId || "";
    const invocationId = active.id || active.invocationId || "";
    const segmentId = active.workflowSegmentId || active.segmentId || "";

    if (!resolvedThreadId) {
      return { cleared: false, reason: "no_active_thread", activeInvocation: active };
    }

    const stopped = await stopWorkflowRun(
      origin,
      cookieHeader,
      {
        projectId,
        threadId: resolvedThreadId,
        invocationId,
        segmentId,
        reason: "user_stop",
      },
      this.log,
      upstreamFetch,
    );

    return {
      cleared: stopped,
      threadId: resolvedThreadId,
      invocationId,
      activeInvocation: active,
    };
  }

  async startNewAiThread({ origin, cookieHeader, projectId, signal, upstreamFetch = globalThis.fetch }) {
    const res = await this.invokeServerAction({
      origin,
      cookieHeader,
      pagePath: `/editor/${encodeURIComponent(projectId)}`,
      routerStateTree: buildEditorRouterStateTree(projectId),
      actionName: "startNewProjectAiThread",
      args: [projectId],
      signal,
      upstreamFetch,
    });
    if (res?.code === "AI_BUSY") {
      throw makeWebHttpError(409, res.error || "Pascal project is busy (AI_BUSY).", "AI_BUSY");
    }
    if (!res?.success || !res?.threadId) {
      throw makeWebHttpError(502, `startNewProjectAiThread failed: ${JSON.stringify(res).slice(0, 220)}`);
    }
    return res;
  }

  async appendAiChatUserMessage({
    origin,
    cookieHeader,
    projectId,
    text,
    uploadedAttachments = [],
    threadId = null,
    sessionId = "",
    isPrivate = false,
    continueThread = false,
    signal,
    upstreamFetch = globalThis.fetch,
  }) {
    const parts = [];
    if (uploadedAttachments.length > 0) {
      parts.push({
        type: "data-project-attachments",
        data: {
          bundles: [
            {
              id: makePascalId("ai_bundle"),
              attachments: uploadedAttachments,
              source: "uploaded",
            },
          ],
        },
      });
      for (const att of uploadedAttachments) {
        parts.push({
          type: "file",
          filename: att.filename,
          mediaType: att.mediaType,
          url: att.url,
        });
      }
    }
    parts.push({ type: "text", text });

    const userMessage = {
      id: makePascalId("ai_client_message"),
      role: "user",
      metadata: {
        createdAt: new Date().toISOString(),
      },
      parts,
    };

    const options = isPrivate
      ? {
          continueThread: false,
          ...(threadId
            ? { privateThreadId: threadId }
            : { privateRequestId: makePascalId("ai_private_req") }),
          sessionId: sessionId || makePascalId("ai_session"),
          threadId: threadId || null,
        }
      : {
          continueThread: Boolean(continueThread && threadId),
          sessionId: sessionId || makePascalId("ai_session"),
          threadId: threadId || null,
        };

    const res = await this.invokeServerAction({
      origin,
      cookieHeader,
      pagePath: `/editor/${encodeURIComponent(projectId)}`,
      routerStateTree: buildEditorRouterStateTree(projectId),
      actionName: "appendAiChatUserMessage",
      args: [projectId, userMessage, options],
      signal,
      upstreamFetch,
    });

    if (res?.code === "AI_BUSY") {
      throw makeWebHttpError(409, res.error || "Pascal project is busy (AI_BUSY).", "AI_BUSY");
    }
    if (!res?.success || !res?.invocationId || !res?.threadId) {
      throw makeWebHttpError(
        502,
        `appendAiChatUserMessage returned unexpected result: ${JSON.stringify(res).slice(0, 260)}`,
      );
    }
    return res;
  }

  async openWorkflowStream({
    origin,
    cookieHeader,
    projectId,
    threadId,
    invocationId,
    segmentId,
    target,
    funding = { source: "pascal" },
    signal,
    upstreamFetch = globalThis.fetch,
  }) {
    const payload = {
      projectId,
      threadId,
      invocationId,
      segmentId,
      modelId: target.modelId,
      engine: target.engine,
      ...(target.engine === "architect" && target.architectEffort
        ? { architectEffort: target.architectEffort }
        : {}),
      ...(target.engine === "model" && target.effort ? { effort: target.effort } : {}),
      funding,
      multiLevel: false,
      hint: {
        selectionType: "level",
        levelName: "Ground floor",
        levelCount: 1,
        nodeCount: 0,
        plugins: [],
        editor: {
          workspace: "edit",
          views: ["3D"],
          focusedView: "3D",
          panel: "Chat",
          mode: "select",
        },
      },
    };

    const resp = await upstreamFetch(`${origin}/api/ai/scene/workflow`, {
      method: "POST",
      headers: makeWebHeaders(origin, cookieHeader, {
        Accept: "text/event-stream",
        "Content-Type": "text/plain;charset=UTF-8",
        Referer: `${origin}/editor/${encodeURIComponent(projectId)}`,
      }),
      body: JSON.stringify(payload),
      redirect: "manual",
      signal,
    });

    if (resp.status === 401 || isSignInRedirect(resp)) {
      throw makeWebHttpError(
        401,
        "Pascal Web session expired on /api/ai/scene/workflow. Refresh your browser Cookie.",
        "session_expired",
      );
    }
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      let errJson = null;
      try {
        errJson = JSON.parse(errText);
      } catch {}
      const code = errJson?.code || errJson?.error?.code || "";
      const msg =
        errJson?.message ||
        errJson?.error?.message ||
        (typeof errJson?.error === "string" ? errJson.error : "") ||
        errText.slice(0, 400) ||
        `HTTP ${resp.status}`;
      throw makeWebHttpError(resp.status, `[Pascal Web ${code || resp.status}] ${msg}`, code);
    }

    return resp;
  }

  async fetchWorkspaceUsageDetails({ origin, cookieHeader, signal, upstreamFetch = globalThis.fetch }) {
    const routerStateTree = buildSettingsRouterStateTree();
    const [usageRes, poolsRes] = await Promise.allSettled([
      this.invokeServerAction({
        origin,
        cookieHeader,
        pagePath: "/settings?view=usage",
        routerStateTree,
        actionName: "readMyWorkspaceUsage",
        args: [],
        signal,
        upstreamFetch,
      }),
      this.invokeServerAction({
        origin,
        cookieHeader,
        pagePath: "/settings?view=usage",
        routerStateTree,
        actionName: "getMyCreditPools",
        args: [],
        signal,
        upstreamFetch,
      }),
    ]);

    return {
      workspaceUsage: usageRes.status === "fulfilled" ? usageRes.value : null,
      creditPools: poolsRes.status === "fulfilled" ? poolsRes.value : null,
    };
  }

  getCachedThread(threadKey) {
    return this.threadCache.get(threadKey) ?? this.ledger?.getThread(threadKey);
  }

  setCachedThread(threadKey, value) {
    if (!threadKey || !value) return;
    this.threadCache.delete(threadKey);
    this.threadCache.set(threadKey, value);
    while (this.threadCache.size > 96) {
      const oldest = this.threadCache.keys().next().value;
      this.threadCache.delete(oldest);
    }
    this.ledger?.setThread(threadKey, value);
  }

  deleteCachedThread(threadKey) {
    if (!threadKey) return;
    this.threadCache.delete(threadKey);
    this.ledger?.deleteThread(threadKey);
  }

  cancelAllInFlight() {
    for (const task of [...this.inFlightTasks]) {
      try {
        task.cancel();
      } catch {}
    }
  }
}
