export const PROVIDER = "pascal-web";
export const PLUGIN_VERSION = "0.4.0";
export const DEFAULT_ORIGIN = "https://editor.pascal.app";
export const ANTHROPIC_NPM = "@ai-sdk/anthropic";

const FULL_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
const THREE_EFFORT_LEVELS = ["low", "medium", "high"];
const LHM_EFFORT_LEVELS = ["low", "high", "max"];
const FAST_EFFORT_LEVELS = ["off", "low", "medium", "high"];

const FULL_VARIANTS = { low: {}, medium: {}, high: {}, xhigh: {}, max: {} };
const THREE_VARIANTS = { low: {}, medium: {}, high: {} };
const LHM_VARIANTS = { low: {}, high: {}, max: {} };
const FAST_VARIANTS = { off: {}, low: {}, medium: {}, high: {} };

export const PRIMARY_MODELS = [
  {
    id: "claude-opus-5-6",
    name: "Claude Opus 5.6 (Pascal Web)",
    engine: "model",
    tier: "pro",
    context: 1000000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: FULL_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: FULL_VARIANTS,
    tag: "Pro · 1M",
  },
  {
    id: "claude-sonnet-5-6",
    name: "Claude Sonnet 5.6 (Pascal Web)",
    engine: "model",
    tier: "free",
    context: 1000000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: FULL_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: FULL_VARIANTS,
    tag: "Free · 1M",
  },
  {
    id: "claude-fable-5-2",
    name: "Claude Fable 5.2 (Pascal Web)",
    engine: "model",
    tier: "pro",
    context: 1000000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: FULL_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: FULL_VARIANTS,
    tag: "Pro · 1M",
  },
  {
    id: "claude-haiku-5-5",
    name: "Claude Sonnet 5.6 Fast (Pascal Web)",
    engine: "model",
    targetModelId: "claude-sonnet-5-6",
    tier: "free",
    context: 1000000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: FULL_EFFORT_LEVELS,
    defaultEffort: "low",
    variants: { low: {}, medium: {} },
    tag: "Free · Fast",
  },
  {
    id: "gpt-6-3-astra",
    name: "GPT-6.3 Astra (Pascal Web)",
    engine: "model",
    tier: "pro",
    context: 1050000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: FULL_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: FULL_VARIANTS,
    tag: "Pro · 1M",
  },
  {
    id: "gpt-6-2-sol",
    name: "GPT-6.2 Sol (Pascal Web)",
    engine: "model",
    tier: "free",
    context: 1050000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: FULL_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: FULL_VARIANTS,
    tag: "Free · 1M",
  },
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon (Pascal Web)",
    engine: "model",
    tier: "pro",
    context: 1048576,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: THREE_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: THREE_VARIANTS,
    tag: "Pro · 1M",
  },
  {
    id: "gemini-helium",
    name: "Gemini Helium (Pascal Web)",
    engine: "model",
    tier: "free",
    context: 1048576,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: THREE_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: THREE_VARIANTS,
    tag: "Free · 1M",
  },
  {
    id: "architect-pro",
    name: "Architect Pro (Pascal Web)",
    engine: "architect",
    architectEffort: "pro",
    targetModelId: "claude-opus-5-6",
    tier: "pro",
    context: 1000000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: [],
    defaultEffort: null,
    variants: {},
    tag: "Architect · Pro",
  },
  {
    id: "architect-high",
    name: "Architect High (Pascal Web)",
    engine: "architect",
    architectEffort: "high",
    targetModelId: "claude-opus-5-6",
    tier: "pro",
    context: 1000000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: [],
    defaultEffort: null,
    variants: {},
    tag: "Architect · High",
  },
];

export const EXTRA_MODELS = [
  {
    id: "architect-medium",
    name: "Architect Medium (Pascal Web)",
    engine: "architect",
    architectEffort: "medium",
    targetModelId: "claude-opus-5-6",
    tier: "free",
    context: 1000000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: [],
    defaultEffort: null,
    variants: {},
    tag: "Architect · Med",
  },
  {
    id: "architect-low",
    name: "Architect Low (Pascal Web)",
    engine: "architect",
    architectEffort: "low",
    targetModelId: "claude-opus-5-6",
    tier: "free",
    context: 1000000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: [],
    defaultEffort: null,
    variants: {},
    tag: "Architect · Low",
  },
  {
    id: "gpt-6-2-astra",
    name: "GPT-6.2 Astra (Pascal Web)",
    engine: "model",
    tier: "pro",
    context: 1050000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: FULL_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: FULL_VARIANTS,
    tag: "Pro · 1M",
  },
  {
    id: "gpt-6-sol",
    name: "GPT-6 Sol (Pascal Web)",
    engine: "model",
    tier: "free",
    context: 1050000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: THREE_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: THREE_VARIANTS,
    tag: "Free · 1M",
  },
  {
    id: "gpt-6-1-terra",
    name: "GPT-6.1 Terra (Pascal Web)",
    engine: "model",
    tier: "free",
    context: 1050000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: THREE_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: THREE_VARIANTS,
    tag: "Free · 1M",
  },
  {
    id: "gpt-6-luna",
    name: "GPT-6 Luna (Pascal Web)",
    engine: "model",
    tier: "free",
    context: 1050000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: FAST_EFFORT_LEVELS,
    defaultEffort: "off",
    variants: FAST_VARIANTS,
    tag: "Free · Fast",
  },
  {
    id: "claude-fable-5-1",
    name: "Claude Fable 5.1 (Pascal Web)",
    engine: "model",
    tier: "pro",
    context: 1000000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: FULL_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: FULL_VARIANTS,
    tag: "Pro · 1M",
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon (Pascal Web)",
    engine: "model",
    tier: "pro",
    context: 1048576,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: THREE_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: THREE_VARIANTS,
    tag: "Pro · 1M",
  },
  {
    id: "gemini-4-argon",
    name: "Gemini 4 Argon (Pascal Web)",
    engine: "model",
    tier: "pro",
    context: 1048576,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: THREE_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: THREE_VARIANTS,
    tag: "Pro · 1M",
  },
  {
    id: "deepseek-v4-pro",
    name: "DeepSeek V4 Pro (Pascal Web)",
    engine: "model",
    tier: "pro",
    context: 1048576,
    output: 128000,
    reasoning: false,
    vision: false,
    effortLevels: [],
    defaultEffort: null,
    variants: {},
    tag: "Pro · 1M",
  },
  {
    id: "deepseek-v4-1-flash",
    name: "DeepSeek V4.1 Flash (Pascal Web)",
    engine: "model",
    tier: "free",
    context: 1048576,
    output: 128000,
    reasoning: false,
    vision: false,
    effortLevels: [],
    defaultEffort: null,
    variants: {},
    tag: "Free · Fast",
  },
  {
    id: "glm-5-4",
    name: "GLM 5.4 (Pascal Web)",
    engine: "model",
    tier: "pro",
    context: 1048576,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: LHM_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: LHM_VARIANTS,
    tag: "Pro · 1M",
  },
  {
    id: "kimi-k3-1-pro",
    name: "Kimi K3.1 Pro (Pascal Web)",
    engine: "model",
    tier: "pro",
    context: 1048576,
    output: 128000,
    reasoning: true,
    vision: false,
    effortLevels: LHM_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: LHM_VARIANTS,
    tag: "Pro · 1M",
  },
  {
    id: "amazon-ergo-1-0",
    name: "Amazon Ergo 1.0 (Pascal Web)",
    engine: "model",
    tier: "free",
    context: 1000000,
    output: 128000,
    reasoning: true,
    vision: false,
    effortLevels: THREE_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: THREE_VARIANTS,
    tag: "Free · 1M",
  },
  {
    id: "grok-4-7",
    name: "Grok 4.7 (Pascal Web)",
    engine: "model",
    tier: "pro",
    context: 500000,
    output: 128000,
    reasoning: true,
    vision: true,
    effortLevels: THREE_EFFORT_LEVELS,
    defaultEffort: "high",
    variants: THREE_VARIANTS,
    tag: "Pro · 500K",
  },
];

export const ALL_MODELS = [...PRIMARY_MODELS, ...EXTRA_MODELS];
export const MODEL_BY_ID = new Map(ALL_MODELS.map((m) => [m.id, m]));

export const MODEL_ALIASES = new Map([
  // Architect aliases (including magpie-pascal compatibility)
  ["architect", "architect-medium"],
  ["pascal-architect", "architect-medium"],
  ["pascal-architect-low", "architect-low"],
  ["pascal-architect-medium", "architect-medium"],
  ["pascal-architect-high", "architect-high"],
  ["pascal-architect-pro", "architect-pro"],
  ["claude-opus-5-6-architect-low", "architect-low"],
  ["claude-opus-5-6-architect-medium", "architect-medium"],
  ["claude-opus-5-6-architect-high", "architect-high"],
  ["claude-opus-5-6-architect-pro", "architect-pro"],
  // Retired / superseded Pascal Web models (from editor bundle module 510405)
  ["glm-5-3", "glm-5-4"],
  ["claude-opus-5-5", "claude-opus-5-6"],
  ["claude-opus-5", "claude-opus-5-6"],
  ["claude-sonnet-5", "claude-opus-5-6"],
  ["claude-sonnet-5-direct", "claude-opus-5-6"],
  ["gemini-4-hydrogen", "gemini-helium"],
  ["gemini-3-1-pro", "gemini-helium"],
  ["gemini-3-8-flash", "gemini-helium"],
  ["gpt-5-6-sol", "gpt-6-sol"],
  ["gpt-5-5", "gpt-6-sol"],
  ["gpt-6-1-sol", "gpt-6-2-sol"],
  ["gpt-6-astra", "gpt-6-2-astra"],
  ["grok-4-6", "grok-4-7"],
  ["claude-haiku-4-5", "gpt-6-luna"],
]);

export function configModel(m) {
  const variants = m.variants && Object.keys(m.variants).length > 0 ? m.variants : undefined;
  const inputModalities = m.vision ? ["text", "image", "pdf"] : ["text"];
  return {
    name: m.name,
    limit: { context: m.context, output: m.output },
    reasoning: Boolean(m.reasoning),
    tool_call: true,
    modalities: { input: inputModalities, output: ["text"] },
    ...(variants ? { variants } : {}),
    ...(m.tag ? { tag: m.tag } : {}),
  };
}

export function runtimeModel(m, apiUrl) {
  const variants = m.variants && Object.keys(m.variants).length > 0 ? m.variants : {};
  const vision = Boolean(m.vision);
  return {
    id: m.id,
    providerID: PROVIDER,
    name: m.name,
    api: { id: m.id, url: apiUrl, npm: ANTHROPIC_NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: m.context, output: m.output },
    capabilities: {
      temperature: true,
      reasoning: Boolean(m.reasoning),
      attachment: vision,
      toolcall: true,
      input: { text: true, audio: false, image: vision, video: false, pdf: vision },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
    },
    variants,
    ...(m.tag ? { tag: m.tag } : {}),
  };
}

export function clampEffortForModel(requestedEffort, spec) {
  const levels = spec?.effortLevels;
  if (!Array.isArray(levels) || levels.length === 0) return undefined;

  const raw = String(requestedEffort || "").trim().toLowerCase();
  if (!raw) return spec.defaultEffort || undefined;

  if (levels.includes(raw)) return raw;

  // Normalize synonyms and clamp to the nearest level supported by this Pascal model.
  if (raw === "none" || raw === "off" || raw === "disabled") {
    if (levels.includes("off")) return "off";
    return levels[0];
  }
  if (raw === "minimal") {
    return levels.includes("low") ? "low" : levels[0];
  }
  if (raw === "medium") {
    if (levels.includes("medium")) return "medium";
    if (levels.includes("high")) return "high";
    return levels[0];
  }
  if (raw === "xhigh") {
    if (levels.includes("xhigh")) return "xhigh";
    if (levels.includes("max")) return "max";
    if (levels.includes("high")) return "high";
    return levels[levels.length - 1];
  }
  if (raw === "max" || raw === "persistent") {
    if (levels.includes("max")) return "max";
    if (levels.includes("xhigh")) return "xhigh";
    if (levels.includes("high")) return "high";
    return levels[levels.length - 1];
  }
  if (raw === "auto") {
    return spec.defaultEffort || levels[0];
  }

  return spec.defaultEffort || levels[0];
}

export function resolveRequestedEffort(body, defaultEffort, effortHeader = "") {
  const raw = String(
    effortHeader || body?.output_config?.effort || body?.reasoning?.effort || "",
  )
    .trim()
    .toLowerCase();
  if (raw) return raw;
  if (body?.thinking?.type === "disabled") return "off";
  if (body?.thinking?.type === "enabled") return "high";
  return defaultEffort || "";
}

export function resolveTargetWorkflow(requestedModel, body = {}, effortHeader = "") {
  const clean = String(requestedModel || "claude-sonnet-5-6")
    .trim()
    .toLowerCase()
    .replace(/^pascal-web\//i, "")
    .replace(/^pascal\//i, "")
    .replace(/\[1m\]$/i, "")
    .replace(/@\d+[km]$/i, "")
    .trim();

  const aliased = MODEL_ALIASES.get(clean) || clean;
  let spec = MODEL_BY_ID.get(aliased);

  if (!spec) {
    if (aliased.includes("fable")) {
      spec = MODEL_BY_ID.get("claude-fable-5-2");
    } else if (aliased.includes("opus")) {
      spec = MODEL_BY_ID.get("claude-opus-5-6");
    } else if (aliased.includes("haiku")) {
      spec = MODEL_BY_ID.get("claude-haiku-5-5");
    } else if (aliased.includes("sonnet")) {
      spec = MODEL_BY_ID.get("claude-sonnet-5-6");
    } else if (aliased.includes("architect")) {
      spec = MODEL_BY_ID.get("architect-medium");
    } else if (aliased) {
      // Allow forward-compatible model IDs newly added on editor.pascal.app
      spec = {
        id: aliased,
        name: aliased,
        engine: "model",
        context: 1000000,
        output: 128000,
        reasoning: true,
        vision: true,
        effortLevels: THREE_EFFORT_LEVELS,
        defaultEffort: "high",
      };
    } else {
      spec = MODEL_BY_ID.get("claude-sonnet-5-6");
    }
  }

  if (spec.engine === "architect") {
    return {
      engine: "architect",
      modelId: spec.targetModelId || "claude-opus-5-6",
      architectEffort: spec.architectEffort || "medium",
      effort: undefined,
      modelKey: spec.id,
      vision: Boolean(spec.vision),
    };
  }

  const rawEffort = resolveRequestedEffort(body, spec.defaultEffort, effortHeader);
  const clampedEffort = clampEffortForModel(rawEffort, spec);
  const targetModelId = spec.targetModelId || spec.id;

  return {
    engine: "model",
    modelId: targetModelId,
    architectEffort: undefined,
    effort: clampedEffort,
    modelKey: spec.id,
    vision: Boolean(spec.vision),
  };
}
