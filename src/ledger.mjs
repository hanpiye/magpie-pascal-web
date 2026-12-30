import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_PERSISTED_THREADS = 96;
const MAX_THREAD_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PERSISTED_SESSION_PROJECTS = 256;
const MAX_SESSION_PROJECT_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const LEDGER_VERSION = 1;

function localDateKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function localMonthKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function formatCredits(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v >= 1000) return v.toLocaleString("en-US", { maximumFractionDigits: 1 });
  if (v >= 10) return Number(v.toFixed(2)).toString();
  if (v >= 1) return Number(v.toFixed(3)).toString();
  return Number(v.toFixed(4)).toString();
}

export function formatTokens(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.floor(v));
}

function emptyAccount(email = "") {
  const now = new Date();
  return {
    email,
    userId: "",
    projectId: "",
    totalCredits: 0,
    todayCredits: 0,
    todayDate: localDateKey(now),
    monthCredits: 0,
    monthKey: localMonthKey(now),
    totalRuns: 0,
    todayRuns: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCachedTokens: 0,
    byModel: {},
    firstSeenAt: now.toISOString(),
    lastUsedAt: null,
    resetAt: null,
  };
}

function normalizeAccount(raw, now = new Date()) {
  const base = emptyAccount(typeof raw?.email === "string" ? raw.email : "");
  if (!raw || typeof raw !== "object") return base;
  const today = localDateKey(now);
  const month = localMonthKey(now);
  const sameDay = raw.todayDate === today;
  const sameMonth = raw.monthKey === month;

  const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  const int = (v) => Math.floor(num(v));

  const byModel = {};
  if (raw.byModel && typeof raw.byModel === "object" && !Array.isArray(raw.byModel)) {
    for (const [modelId, m] of Object.entries(raw.byModel)) {
      if (!m || typeof m !== "object") continue;
      byModel[modelId] = {
        credits: num(m.credits),
        runs: int(m.runs),
        inputTokens: int(m.inputTokens),
        outputTokens: int(m.outputTokens),
        cachedTokens: int(m.cachedTokens),
      };
    }
  }

  return {
    email: typeof raw.email === "string" ? raw.email : "",
    userId: typeof raw.userId === "string" ? raw.userId : "",
    projectId: typeof raw.projectId === "string" ? raw.projectId : "",
    totalCredits: num(raw.totalCredits),
    todayCredits: sameDay ? num(raw.todayCredits) : 0,
    todayDate: today,
    monthCredits: sameMonth ? num(raw.monthCredits) : 0,
    monthKey: month,
    totalRuns: int(raw.totalRuns),
    todayRuns: sameDay ? int(raw.todayRuns) : 0,
    totalInputTokens: int(raw.totalInputTokens),
    totalOutputTokens: int(raw.totalOutputTokens),
    totalCachedTokens: int(raw.totalCachedTokens),
    byModel,
    firstSeenAt: typeof raw.firstSeenAt === "string" ? raw.firstSeenAt : base.firstSeenAt,
    lastUsedAt: typeof raw.lastUsedAt === "string" ? raw.lastUsedAt : null,
    resetAt: typeof raw.resetAt === "string" ? raw.resetAt : null,
  };
}

export class PascalWebLedger {
  constructor(storagePath = "", log = () => {}) {
    this.storagePath = typeof storagePath === "string" ? storagePath.trim() : "";
    this.log = log;
    this.accounts = new Map();
    this.threads = new Map();
    this.sessionProjects = new Map();
    this.load();
  }

  load() {
    if (!this.storagePath) return;
    try {
      if (!fs.existsSync(this.storagePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.storagePath, "utf8"));
      if (!parsed || typeof parsed !== "object") return;
      const now = new Date();
      if (parsed.accounts && typeof parsed.accounts === "object") {
        for (const [k, v] of Object.entries(parsed.accounts)) {
          if (typeof k === "string" && k) {
            this.accounts.set(k, normalizeAccount(v, now));
          }
        }
      }
      if (parsed.threads && typeof parsed.threads === "object") {
        const cutoff = Date.now() - MAX_THREAD_AGE_MS;
        for (const [k, v] of Object.entries(parsed.threads)) {
          if (
            typeof k === "string" &&
            k &&
            v &&
            typeof v === "object" &&
            typeof v.threadId === "string" &&
            (!v.updatedAt || v.updatedAt >= cutoff)
          ) {
            this.threads.set(k, v);
          }
        }
      }
      if (parsed.sessionProjects && typeof parsed.sessionProjects === "object") {
        const projCutoff = Date.now() - MAX_SESSION_PROJECT_AGE_MS;
        for (const [k, v] of Object.entries(parsed.sessionProjects)) {
          if (
            typeof k === "string" &&
            k &&
            v &&
            typeof v === "object" &&
            typeof v.projectId === "string" &&
            (!v.updatedAt || v.updatedAt >= projCutoff)
          ) {
            this.sessionProjects.set(k, v);
          }
        }
      }
    } catch (err) {
      this.log?.("warn", "Failed to load Pascal Web ledger", { error: err?.message || String(err) });
    }
  }

  pruneExpiredThreads(nowMs = Date.now()) {
    const cutoff = nowMs - MAX_THREAD_AGE_MS;
    for (const [k, v] of this.threads.entries()) {
      if (v?.updatedAt && v.updatedAt < cutoff) {
        this.threads.delete(k);
      }
    }
    const projCutoff = nowMs - MAX_SESSION_PROJECT_AGE_MS;
    for (const [k, v] of this.sessionProjects.entries()) {
      if (v?.updatedAt && v.updatedAt < projCutoff) {
        this.sessionProjects.delete(k);
      }
    }
  }

  save() {
    if (!this.storagePath) return;
    let tmpPath = "";
    try {
      this.pruneExpiredThreads();
      const dir = path.dirname(this.storagePath);
      fs.mkdirSync(dir, { recursive: true });
      const payload = {
        version: LEDGER_VERSION,
        updatedAt: new Date().toISOString(),
        accounts: Object.fromEntries(this.accounts.entries()),
        threads: Object.fromEntries(this.threads.entries()),
        sessionProjects: Object.fromEntries(this.sessionProjects.entries()),
      };
      const suffix = crypto.randomBytes(4).toString("hex");
      tmpPath = `${this.storagePath}.${process.pid}.${Date.now()}.${suffix}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
      try {
        fs.renameSync(tmpPath, this.storagePath);
        tmpPath = "";
      } catch (renameErr) {
        if (renameErr?.code === "EPERM" || renameErr?.code === "EACCES" || renameErr?.code === "EBUSY") {
          fs.copyFileSync(tmpPath, this.storagePath);
        } else {
          throw renameErr;
        }
      }
    } catch (err) {
      this.log?.("warn", "Failed to save Pascal Web ledger", { error: err?.message || String(err) });
    } finally {
      if (tmpPath) {
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {}
      }
    }
  }

  getAccount(accountKey, now = new Date()) {
    const existing = this.accounts.get(accountKey);
    if (!existing) return normalizeAccount(null, now);
    const normalized = normalizeAccount(existing, now);
    this.accounts.set(accountKey, normalized);
    return normalized;
  }

  recordRun(accountKey, entry = {}, now = new Date()) {
    if (!accountKey) return null;
    const acct = this.getAccount(accountKey, now);
    const {
      email = "",
      userId = "",
      projectId = "",
      model = "unknown",
      credits = null,
      inputTokens = 0,
      outputTokens = 0,
      cachedTokens = 0,
      countRun = true,
    } = entry;

    if (email) acct.email = email;
    if (userId) acct.userId = userId;
    if (projectId) acct.projectId = projectId;

    const hasCredits = typeof credits === "number" && Number.isFinite(credits) && credits >= 0;
    const safeCredits = hasCredits ? credits : 0;
    const safeIn = Number.isFinite(inputTokens) && inputTokens > 0 ? Math.floor(inputTokens) : 0;
    const safeOut = Number.isFinite(outputTokens) && outputTokens > 0 ? Math.floor(outputTokens) : 0;
    const safeCached = Number.isFinite(cachedTokens) && cachedTokens > 0 ? Math.floor(cachedTokens) : 0;

    if (hasCredits) {
      acct.totalCredits += safeCredits;
      acct.todayCredits += safeCredits;
      acct.monthCredits += safeCredits;
    }
    if (countRun) {
      acct.totalRuns += 1;
      acct.todayRuns += 1;
    }
    acct.totalInputTokens += safeIn;
    acct.totalOutputTokens += safeOut;
    acct.totalCachedTokens += safeCached;
    acct.lastUsedAt = now.toISOString();

    const mKey = String(model || "unknown");
    const mStats = acct.byModel[mKey] || {
      credits: 0,
      runs: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
    };
    if (hasCredits) mStats.credits += safeCredits;
    if (countRun) mStats.runs += 1;
    mStats.inputTokens += safeIn;
    mStats.outputTokens += safeOut;
    mStats.cachedTokens += safeCached;
    acct.byModel[mKey] = mStats;

    this.accounts.set(accountKey, acct);
    this.save();
    return acct;
  }

  resetAccount(accountKey, now = new Date()) {
    if (!accountKey) return null;
    const prev = this.accounts.get(accountKey);
    const fresh = emptyAccount(prev?.email || "");
    fresh.userId = prev?.userId || "";
    fresh.projectId = prev?.projectId || "";
    fresh.resetAt = now.toISOString();
    this.accounts.set(accountKey, fresh);
    this.save();
    return fresh;
  }

  getThread(threadKey) {
    return this.threads.get(threadKey);
  }

  setThread(threadKey, value) {
    if (!threadKey || !value) return;
    this.threads.delete(threadKey);
    this.threads.set(threadKey, { ...value, updatedAt: Date.now() });
    while (this.threads.size > MAX_PERSISTED_THREADS) {
      const oldestKey = this.threads.keys().next().value;
      this.threads.delete(oldestKey);
    }
    this.save();
  }

  deleteThread(threadKey) {
    if (!threadKey) return;
    if (this.threads.delete(threadKey)) {
      this.save();
    }
  }

  getSessionProject(cacheKey) {
    return this.sessionProjects.get(cacheKey);
  }

  setSessionProject(cacheKey, value) {
    if (!cacheKey || !value?.projectId) return;
    this.sessionProjects.delete(cacheKey);
    this.sessionProjects.set(cacheKey, { ...value, updatedAt: Date.now() });
    while (this.sessionProjects.size > MAX_PERSISTED_SESSION_PROJECTS) {
      const oldestKey = this.sessionProjects.keys().next().value;
      this.sessionProjects.delete(oldestKey);
    }
    this.save();
  }

  deleteSessionProject(cacheKey) {
    if (!cacheKey) return;
    if (this.sessionProjects.delete(cacheKey)) {
      this.save();
    }
  }
}
