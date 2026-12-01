import { Type } from "typebox";
import { CONFIG_DIR_NAME, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const EXTENSION_ID = "session-rotator";
const USAGE_ENTRY = "session-rotator-usage";
const PENDING_ENTRY = "session-rotator-pending";
const DEFAULT_THRESHOLD = 1_000_000;

interface Config {
  enabled?: boolean;
  thresholdTokens?: number;
}

interface Handoff {
  createdAt: string;
  cwd: string;
  sessionId: string;
  inputTokens: number;
  thresholdTokens: number;
  completedItem: string;
  progress: string;
  verification: string;
  nextAction: string;
  notes?: string;
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object" ? value as Record<string, any> : {};
}

function parseTokenAmount(raw: string): number | undefined {
  const match = raw.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([kmg])?$/);
  if (!match) return undefined;
  const multiplier = match[2] === "k" ? 1_000 : match[2] === "m" ? 1_000_000 : match[2] === "g" ? 1_000_000_000 : 1;
  const value = Math.floor(Number(match[1]) * multiplier);
  return Number.isSafeInteger(value) && value >= 1_000 ? value : undefined;
}

interface UsageAccountingState {
  totalInputTokens: number;
  lastPromptInputTokens?: number;
}

function finiteTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Estimate newly introduced prompt tokens, rather than summing every full prompt.
 *
 * Cache-aware providers expose uncached input and cache writes separately, so
 * cacheRead is deliberately excluded: it is previously-seen context sent again.
 * cacheWrite1h is a subset of cacheWrite and must not be added separately.
 *
 * Providers without cache accounting commonly report the whole prompt as
 * usage.input on every request. For those, count only the increase over the
 * previous prompt size. A decrease is treated as a context reset (e.g. compaction)
 * and establishes a new baseline without subtracting already-counted session work.
 */
function accountUsage(message: unknown, state: UsageAccountingState): UsageAccountingState {
  const usage = asRecord(asRecord(message).usage);
  const input = finiteTokenCount(usage.input);
  const cacheRead = finiteTokenCount(usage.cacheRead);
  const cacheWrite = finiteTokenCount(usage.cacheWrite);

  if (input === 0 && cacheRead === 0 && cacheWrite === 0) return state;

  let addedInputTokens: number;
  if (cacheRead > 0 || cacheWrite > 0) {
    // Pi's normalized Usage separates cache reads/writes from uncached input.
    // cacheRead is repeated history; cacheWrite is newly introduced prompt data.
    addedInputTokens = input + cacheWrite;
  } else if (state.lastPromptInputTokens === undefined) {
    // First observed request in a provider with no cache accounting.
    addedInputTokens = input;
  } else if (input >= state.lastPromptInputTokens) {
    // The provider reports the full prompt each time: only count its growth.
    addedInputTokens = input - state.lastPromptInputTokens;
  } else {
    // Prompt got shorter (usually compaction or branch/context reset).
    addedInputTokens = 0;
  }

  // Keep a total-prompt-size baseline even when cache accounting is available,
  // so a later cache miss/expiry can safely switch to the full-prompt delta path.
  const promptSize = input + cacheRead + cacheWrite;
  return {
    totalInputTokens: state.totalInputTokens + addedInputTokens,
    lastPromptInputTokens: promptSize,
  };
}

function readJson(path: string): Config | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" ? parsed as Config : undefined;
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

function formatTokens(value: number): string {
  return new Intl.NumberFormat("en-US").format(Math.floor(value));
}

function recoverUsage(entries: unknown[]): UsageAccountingState {
  let state: UsageAccountingState = { totalInputTokens: 0 };
  for (const rawEntry of entries) {
    const entry = asRecord(rawEntry);
    if (entry.type === "message") {
      const message = asRecord(entry.message);
      if (message.role === "assistant") state = accountUsage(message, state);
    }
  }
  return state;
}

function recoverPending(entries: unknown[]): Handoff | undefined {
  let pending: Handoff | undefined;
  for (const rawEntry of entries) {
    const entry = asRecord(rawEntry);
    if (entry.customType === PENDING_ENTRY) {
      const data = asRecord(entry.data);
      if (data.status === "pending" && data.handoff) pending = data.handoff as Handoff;
      if (data.status === "completed" || data.status === "cancelled") pending = undefined;
    }
  }
  return pending;
}

export default function (pi: ExtensionAPI) {
  let inputTokens = 0;
  let lastPromptInputTokens: number | undefined;
  let thresholdTokens = DEFAULT_THRESHOLD;
  let enabled = true;
  let configPath = join(homedir(), ".pi", "agent", "session-rotator.json");
  let pendingHandoff: Handoff | undefined;
  let internalCommandQueued = false;
  let notifiedThreshold = false;

  function loadConfig(cwd: string) {
    const globalPath = join(homedir(), ".pi", "agent", "session-rotator.json");
    const projectPath = join(cwd, CONFIG_DIR_NAME, "session-rotator.json");
    configPath = existsSync(projectPath) ? projectPath : globalPath;
    const config = readJson(configPath) ?? {};
    enabled = config.enabled !== false;
    thresholdTokens = typeof config.thresholdTokens === "number" && config.thresholdTokens >= 1_000
      ? Math.floor(config.thresholdTokens)
      : DEFAULT_THRESHOLD;
  }

  function due(): boolean {
    return enabled && inputTokens >= thresholdTokens;
  }

  function updateStatus(ctx: { ui: any }) {
    const remaining = Math.max(0, thresholdTokens - inputTokens);
    const state = !enabled ? "off" : due() ? "ROTATION DUE" : `${formatTokens(remaining)} tokens left`;
    ctx.ui.setStatus(EXTENSION_ID, `rotate: ${state}`);
  }

  function notify(ctx: { hasUI?: boolean; ui: any }, message: string, level: "info" | "warning" | "error" = "info") {
    if (ctx.hasUI) ctx.ui.notify(message, level);
  }

  pi.on("session_start", async (_event, ctx) => {
    loadConfig(ctx.cwd);
    // getBranch() gives the active path in chronological order, excluding abandoned branches.
    const entries = ctx.sessionManager.getBranch() as unknown[];
    const recoveredUsage = recoverUsage(entries);
    inputTokens = recoveredUsage.totalInputTokens;
    lastPromptInputTokens = recoveredUsage.lastPromptInputTokens;
    pendingHandoff = recoverPending(entries);
    internalCommandQueued = false;
    notifiedThreshold = false;
    updateStatus(ctx);
    if (pendingHandoff) {
      notify(ctx, "A session rotation handoff is pending. Run /rotation recover to complete it.", "warning");
    } else if (due()) {
      notify(ctx, `Session new-input-token threshold reached (${formatTokens(inputTokens)} / ${formatTokens(thresholdTokens)}). Finish the current GLLA work item, then rotate.`, "warning");
      notifiedThreshold = true;
    }
  });

  pi.on("message_end", async (event, ctx) => {
    const message = asRecord(event.message);
    if (message.role !== "assistant") return;
    const nextUsage = accountUsage(message, { totalInputTokens: inputTokens, lastPromptInputTokens });
    const added = nextUsage.totalInputTokens - inputTokens;
    inputTokens = nextUsage.totalInputTokens;
    lastPromptInputTokens = nextUsage.lastPromptInputTokens;
    if (added <= 0) {
      // Persist the new prompt-size baseline too, especially after compaction.
      pi.appendEntry(USAGE_ENTRY, {
        version: 2,
        totalInputTokens: inputTokens,
        lastPromptInputTokens,
        addedInputTokens: 0,
        timestamp: Date.now(),
      });
      updateStatus(ctx);
      return;
    }
    pi.appendEntry(USAGE_ENTRY, {
      version: 2,
      totalInputTokens: inputTokens,
      lastPromptInputTokens,
      addedInputTokens: added,
      timestamp: Date.now(),
    });
    updateStatus(ctx);
    if (due() && !notifiedThreshold) {
      notifiedThreshold = true;
      notify(ctx, `Session new-input-token rotation threshold reached (${formatTokens(inputTokens)} / ${formatTokens(thresholdTokens)}). Finish the current GLLA work item, then rotate.`, "warning");
    }
  });

  pi.on("before_agent_start", (event) => {
    const base = `\n\n<session-rotation-policy>\nWhen working on an active GLLA /goal, work sequentially through its frontier of open work items: choose one item, carry it to a stable and verifiable stopping point, record its status/evidence in GLLA, and only then move to another item. Avoid spreading partial implementation across several open items. At each completed item boundary, consider whether a fresh session would reduce accumulated-context errors. You may call rotate_session before the token threshold if rotation is useful; otherwise continue in the current session. Session rotation is independent of GLLA compaction; ordinary compaction may still happen.\n</session-rotation-policy>`;
    const dueInstruction = due()
      ? `\n\n<session-rotation-due>\nThe new-input-token threshold for this Pi session has been reached (${formatTokens(inputTokens)} / ${formatTokens(thresholdTokens)}). This is now a mandatory rotation at the next safe GLLA item boundary, not an instruction to interrupt the current item. Do not begin another item after completing the current one. Record its status/evidence in GLLA, then call rotate_session with an accurate handoff if other open items remain. If the current item is not yet at a safe boundary, keep working until it is. If the goal has no remaining work, let GLLA complete its normal verification instead of rotating.\n</session-rotation-due>`
      : `\n\n<session-rotation-budget>\nCurrent new session input (reused context excluded): ${formatTokens(inputTokens)} / ${formatTokens(thresholdTokens)} tokens. The threshold has not been reached. Rotation is optional: at a completed GLLA item boundary, use the glla-session-rotation skill to decide whether to rotate or continue. Do not rotate in the middle of an item merely to reset the counter.\n</session-rotation-budget>`;
    return { systemPrompt: `${event.systemPrompt}${base}${dueInstruction}` };
  });

  pi.registerTool({
    name: "rotate_session",
    label: "Rotate session",
    description: "After a GLLA /goal frontier item has been completed and recorded, rotate into a fresh Pi session and immediately resume the same goal. After calling this tool, give the user only 1–2 concise sentences stating what the just-finished item accomplished and its verification outcome. The model may rotate proactively below the token threshold; once the threshold is reached, rotation is required at the next safe item boundary if open items remain. Never use mid-item or to claim the whole goal is complete.",
    parameters: Type.Object({
      completedItem: Type.String({ description: "The exact GLLA work item just completed." }),
      progress: Type.String({ description: "Concise description of changes and progress made for this item." }),
      verification: Type.String({ description: "Tests, checks, evidence, or other verification performed and their results." }),
      nextAction: Type.String({ description: "The next open frontier item to work on, or the immediate next step." }),
      notes: Type.Optional(Type.String({ description: "Important constraints, discoveries, files, or caveats the next session needs." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!enabled) {
        return { content: [{ type: "text", text: "Session rotation is disabled. Enable it in session-rotator.json or with /rotation enable." }], isError: true };
      }
      if (pendingHandoff) {
        return { content: [{ type: "text", text: "A session rotation is already pending. Finish the current response; the extension will perform it when Pi settles." }], isError: true };
      }
      const completedItem = String(params.completedItem ?? "").trim();
      const progress = String(params.progress ?? "").trim();
      const verification = String(params.verification ?? "").trim();
      const nextAction = String(params.nextAction ?? "").trim();
      if (!completedItem || !progress || !verification || !nextAction) {
        return { content: [{ type: "text", text: "A complete handoff requires completedItem, progress, verification, and nextAction." }], isError: true };
      }
      pendingHandoff = {
        createdAt: new Date().toISOString(),
        cwd: ctx.cwd,
        sessionId: ctx.sessionManager.getSessionId(),
        inputTokens,
        thresholdTokens,
        completedItem,
        progress,
        verification,
        nextAction,
        notes: params.notes ? String(params.notes) : undefined,
      };
      pi.appendEntry(PENDING_ENTRY, { status: "pending", handoff: pendingHandoff, timestamp: Date.now() });
      return {
        content: [{ type: "text", text: "Handoff saved. Stop after this response; do not start another GLLA item. The extension will replace this session and immediately resume the existing /goal. Your final response to the user must be no more than 1–2 concise sentences describing what the just-completed item accomplished and the verification result; do not repeat the handoff or describe the rotation mechanics." }],
        details: { rotationPending: true, inputTokens, thresholdTokens },
      };
    },
  });

  async function performRotation(ctx: any) {
    if (!pendingHandoff) return;
    const handoff = pendingHandoff;
    const parentSession = ctx.sessionManager.getSessionFile() ?? undefined;
    const handoffText = [
      "# GLLA session handoff",
      "",
      `Created: ${handoff.createdAt}`,
      `Previous session newly introduced input tokens: ${formatTokens(handoff.inputTokens)} / ${formatTokens(handoff.thresholdTokens)}`,
      `Working directory: ${handoff.cwd}`,
      "",
      "## Just completed",
      handoff.completedItem,
      "",
      "## Progress",
      handoff.progress,
      "",
      "## Verification",
      handoff.verification,
      "",
      "## Next frontier item",
      handoff.nextAction,
      "",
      "## Notes and constraints",
      handoff.notes?.trim() || "None supplied.",
      "",
      "## Continuation rules",
      "1. Reconcile this handoff with the repository and the durable GLLA goal state; do not trust claims blindly.",
      "2. Do not repeat the completed item unless verification or current repository state shows it is incomplete.",
      "3. Continue the existing GLLA /goal; do not create a replacement goal.",
      "4. Work on one open frontier item at a time and record progress in GLLA.",
      "5. Do not claim whole-goal completion until its full acceptance contract is satisfied.",
      "6. Start work immediately: after reconciling the handoff and GLLA state, continue the existing /goal on the specified next frontier item without asking the user for permission or waiting for another prompt.",
      "7. Do not respond with a status-only summary. Begin executing the next item in this fresh session.",
    ].join("\n");

    // Mark the old session as rotated before replacement. If Pi cancels or
    // throws, restore the pending marker so /rotation recover can retry.
    pi.appendEntry(PENDING_ENTRY, { status: "completed", timestamp: Date.now() });
    try {
      const result = await ctx.newSession({
      parentSession,
      setup: async (sessionManager: any) => {
        sessionManager.appendMessage({
          role: "user",
          content: [{ type: "text", text: handoffText }],
          timestamp: Date.now(),
        });
      },
        withSession: async (newCtx: any) => {
          // This invokes GLLA's own resume command in the replacement session.
          await newCtx.sendUserMessage("/goal resume", { expandPromptTemplates: true });
        },
      });

      if (result?.cancelled) {
        pi.appendEntry(PENDING_ENTRY, { status: "pending", handoff, timestamp: Date.now() });
        notify(ctx, "Session rotation was cancelled; the handoff remains available via /rotation recover.", "warning");
        return;
      }
      pendingHandoff = undefined;
    } catch (error) {
      pi.appendEntry(PENDING_ENTRY, { status: "pending", handoff, timestamp: Date.now() });
      throw error;
    }
  }

  pi.registerCommand("rotation-internal", {
    description: "Internal session-rotator handoff command",
    handler: async (_args, ctx) => {
      if (!pendingHandoff) return;
      await ctx.waitForIdle();
      await performRotation(ctx);
    },
  });

  pi.on("agent_before_settle", async (event) => {
    if (!pendingHandoff) return;
    // Override GLLA's queued continuation at this boundary. The replacement
    // session will resume the same durable goal after the old run is settled.
    return { entries: event.entries, continue: false };
  });

  pi.on("agent_settled", async () => {
    if (!pendingHandoff || internalCommandQueued) return;
    internalCommandQueued = true;
    // Slash-command expansion routes this through the command context, which
    // is where Pi exposes ctx.newSession().
    await pi.sendUserMessage("/rotation-internal", { expandPromptTemplates: true });
  });

  pi.registerCommand("rotation", {
    description: "Show or configure automatic session rotation",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const action = (parts[0] ?? "status").toLowerCase();
      if (action === "status") {
        const pending = pendingHandoff ? "; handoff pending" : "";
        ctx.ui.notify(`Session rotation ${enabled ? "enabled" : "disabled"}: ${formatTokens(inputTokens)} / ${formatTokens(thresholdTokens)} new input tokens (reused context excluded)${due() ? " (rotation required at next item boundary)" : " (optional rotation)"}${pending}`, due() ? "warning" : "info");
        return;
      }
      if (action === "set" || action === "threshold") {
        const parsed = parseTokenAmount(parts[1] ?? "");
        if (!parsed) {
          ctx.ui.notify("Usage: /rotation set 1m (minimum 1k; suffixes k, m, g are supported)", "error");
          return;
        }
        thresholdTokens = parsed;
        const config = readJson(configPath) ?? {};
        writeJsonAtomic(configPath, { ...config, enabled, thresholdTokens });
        notifiedThreshold = false;
        updateStatus(ctx);
        ctx.ui.notify(`Session rotation consideration threshold set to ${formatTokens(thresholdTokens)} new input tokens (reused context excluded).`, "info");
        return;
      }
      if (action === "enable" || action === "disable") {
        enabled = action === "enable";
        const config = readJson(configPath) ?? {};
        writeJsonAtomic(configPath, { ...config, enabled, thresholdTokens });
        updateStatus(ctx);
        ctx.ui.notify(`Session rotation ${enabled ? "enabled" : "disabled"}.`, "info");
        return;
      }
      if (action === "recover") {
        if (!pendingHandoff) {
          ctx.ui.notify("No pending session-rotation handoff was found.", "info");
          return;
        }
        await ctx.waitForIdle();
        await performRotation(ctx);
        return;
      }
      ctx.ui.notify("Usage: /rotation [status|set 1m|enable|disable|recover]", "info");
    },
  });

  pi.on("resources_discover", async () => ({
    skillPaths: [join(dirname(fileURLToPath(import.meta.url)), "..", "skills")],
  }));
}
