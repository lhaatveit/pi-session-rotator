import { Type } from "typebox";
import { CONFIG_DIR_NAME, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const EXTENSION_ID = "session-rotator";
const USAGE_ENTRY = "session-rotator-usage";
const PENDING_ENTRY = "session-rotator-pending";
const ROTATION_COUNT_ENTRY = "session-rotator-count";
const DEFAULT_THRESHOLD = 1_000_000;

interface Config {
  enabled?: boolean;
  thresholdTokens?: number;
  rotationMessage?: string;
}

interface Handoff {
  createdAt: string;
  cwd: string;
  sessionId: string;
  inputTokens: number;
  thresholdTokens: number;
  parentTask: string;
  workUnit: string;
  progress: string;
  verification: string;
  progressLocation: string;
  nextAction: string;
  notes?: string;
  progressMessage: string;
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

function normalizeOneSentence(value: string, fallback: string): string {
  const cleaned = value.replace(/\s+/g, " ").trim();
  const source = cleaned || fallback.replace(/\s+/g, " ").trim();
  // Keep this as a compact progress cue, not another full handoff summary.
  const firstSentence = source.match(/^(.+?[.!?])(?:\s|$)/)?.[1] ?? source;
  const capped = firstSentence.slice(0, 500).trim();
  return /[.!?]$/.test(capped) ? capped : `${capped}.`;
}

function parseRotationMessage(raw: string): string | undefined {
  const value = raw.trim();
  if (!value) return "";
  if (value.toLowerCase() === "clear") return "";
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed !== "string") return undefined;
      return parsed.trim();
    } catch {
      return undefined;
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).trim();
  }
  return value;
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

function recoverRotationCount(entries: unknown[]): number {
  let count = 0;
  for (const rawEntry of entries) {
    const entry = asRecord(rawEntry);
    if (entry.customType !== ROTATION_COUNT_ENTRY) continue;
    const data = asRecord(entry.data);
    if (typeof data.count === "number" && Number.isFinite(data.count) && data.count >= 0) {
      count = Math.max(count, Math.floor(data.count));
    }
  }
  return count;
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
  let rotationCount = 0;
  let lastPromptInputTokens: number | undefined;
  let thresholdTokens = DEFAULT_THRESHOLD;
  let rotationMessage = "";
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
    rotationMessage = typeof config.rotationMessage === "string" ? config.rotationMessage.trim() : "";
  }

  function due(): boolean {
    return enabled && inputTokens >= thresholdTokens;
  }

  function updateStatus(ctx: { ui: any }) {
    const remaining = Math.max(0, thresholdTokens - inputTokens);
    const state = !enabled ? "off" : due() ? "ROTATION DUE" : `${formatTokens(remaining)} tokens left`;
    ctx.ui.setStatus(EXTENSION_ID, `rotate #${rotationCount}: ${state}`);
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
    rotationCount = recoverRotationCount(entries);
    lastPromptInputTokens = recoveredUsage.lastPromptInputTokens;
    pendingHandoff = recoverPending(entries);
    internalCommandQueued = false;
    notifiedThreshold = false;
    updateStatus(ctx);
    if (pendingHandoff) {
      notify(ctx, "A session rotation handoff is pending. Run /rotation recover to complete it.", "warning");
    } else if (due()) {
      notify(ctx, `Session new-input-token threshold reached (${formatTokens(inputTokens)} / ${formatTokens(thresholdTokens)}). Finish the current work unit inside the GLLA task, then rotate.`, "warning");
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
      notify(ctx, `Session new-input-token rotation threshold reached (${formatTokens(inputTokens)} / ${formatTokens(thresholdTokens)}). Finish the current work unit inside the GLLA task, then rotate.`, "warning");
    }
  });

  pi.on("before_agent_start", (event) => {
    const base = `\n\n<session-rotation-policy>\nWhen working on an active GLLA /goal, work sequentially through one bounded unit inside the current GLLA task at a time (for example, one function in a large function-by-function task). Use the project's existing progress tracker/source of truth and GLLA state; never create or maintain a separate rotator-owned task list or ledger. After a function or other meaningful unit is complete and its progress is recorded in the project's existing tracking location, consider whether a fresh session would reduce accumulated-context errors. The parent GLLA task may remain open across many rotations. You may call rotate_session before the token threshold if rotation is useful; otherwise continue in the current session. Session rotation is independent of GLLA compaction; ordinary compaction may still happen.\n</session-rotation-policy>`;
    const dueInstruction = due()
      ? `\n\n<session-rotation-due>\nThe new-input-token threshold for this Pi session has been reached (${formatTokens(inputTokens)} / ${formatTokens(thresholdTokens)}). This is now a mandatory rotation at the next safe work-unit boundary inside the current GLLA task, not an instruction to interrupt the current unit or to mark the parent task complete. Do not begin another function/sub-unit after reaching that boundary. Record progress in the project's existing source of truth and GLLA as appropriate, then call rotate_session with an accurate handoff if meaningful work remains. If the current unit is not yet at a safe boundary, keep working until it is. If the project's work inventory is exhausted and the parent task is ready for normal GLLA verification, let GLLA complete its normal flow instead of rotating.\n</session-rotation-due>`
      : `\n\n<session-rotation-budget>\nCurrent new session input (reused context excluded): ${formatTokens(inputTokens)} / ${formatTokens(thresholdTokens)} tokens. The threshold has not been reached. Rotation is optional: after a bounded unit inside the current GLLA task is complete or at a meaningful durable checkpoint, use the glla-session-rotation skill to decide whether to rotate or continue. Do not rotate in the middle of an operation merely to reset the counter.\n</session-rotation-budget>`;
    return { systemPrompt: `${event.systemPrompt}${base}${dueInstruction}` };
  });

  pi.registerTool({
    name: "rotate_session",
    label: "Rotate session",
    description: "After meaningful progress on one bounded unit inside an active GLLA /goal task (for example, one function in a very large task), rotate into a fresh Pi session and immediately resume the same goal. The parent GLLA task does NOT need to be complete. Use the project's existing progress tracker; never create a separate rotator ledger. Call only at a durable boundary, not during an active edit or tool operation. Supply `summary` as one concise sentence describing the work unit and its verification; this is passed to the new session. After calling, give the user at most 1–2 concise sentences. Below the token threshold rotation is optional; above it rotation is required at the next safe unit boundary if work remains.",
    parameters: Type.Object({
      parentTask: Type.String({ description: "The active GLLA task that is continuing across sessions. Explicitly state that it remains open if it is not complete." }),
      workUnit: Type.String({ description: "The function, subtask, or bounded unit just completed, or the meaningful checkpoint reached. This is not necessarily a completed GLLA task." }),
      progress: Type.String({ description: "Concise description of changes and progress made, including important files or commits." }),
      verification: Type.String({ description: "Tests, checks, evidence, or other verification performed and their real results." }),
      progressLocation: Type.String({ description: "Where the project already records completed/pending work (file, issue, checklist, inventory, or other source of truth). Do not create a new tracking file for the rotator." }),
      nextAction: Type.String({ description: "The next unit to work on, or the rule for selecting it from the project's existing progress tracker." }),
      summary: Type.String({ description: "Required: one concise sentence (ideally 15–30 words) describing the work just completed and its verification. This is shown to the new session as the previous-rotation progress message." }),
      notes: Type.Optional(Type.String({ description: "Important constraints, discoveries, files, or caveats the next session needs." })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (!enabled) {
        return { content: [{ type: "text", text: "Session rotation is disabled. Enable it in session-rotator.json or with /rotation enable." }], isError: true };
      }
      if (pendingHandoff) {
        return { content: [{ type: "text", text: "A session rotation is already pending. Finish the current response; the extension will perform it when Pi settles." }], isError: true };
      }
      const parentTask = String(params.parentTask ?? "").trim();
      const workUnit = String(params.workUnit ?? "").trim();
      const progress = String(params.progress ?? "").trim();
      const verification = String(params.verification ?? "").trim();
      const progressLocation = String(params.progressLocation ?? "").trim();
      const nextAction = String(params.nextAction ?? "").trim();
      const summary = String(params.summary ?? "").trim();
      if (!parentTask || !workUnit || !progress || !verification || !progressLocation || !nextAction || !summary) {
        return { content: [{ type: "text", text: "A complete handoff requires parentTask, workUnit, progress, verification, progressLocation, nextAction, and a one-sentence summary." }], isError: true };
      }
      pendingHandoff = {
        createdAt: new Date().toISOString(),
        cwd: ctx.cwd,
        sessionId: ctx.sessionManager.getSessionId(),
        inputTokens,
        thresholdTokens,
        parentTask,
        workUnit,
        progress,
        verification,
        progressLocation,
        nextAction,
        progressMessage: normalizeOneSentence(
          summary,
          `Completed ${workUnit}; verification: ${verification}.`,
        ),
        notes: params.notes ? String(params.notes) : undefined,
      };
      pi.appendEntry(PENDING_ENTRY, { status: "pending", handoff: pendingHandoff, timestamp: Date.now() });
      return {
        content: [{ type: "text", text: "Handoff saved. Stop after this response; do not start another work unit in the still-open GLLA task. The extension will replace this session and immediately resume the existing /goal. Your final response to the user must be no more than 1–2 concise sentences describing what the just-completed item accomplished and the verification result; do not repeat the handoff or describe the rotation mechanics." }],
        details: { rotationPending: true, inputTokens, thresholdTokens },
      };
    },
  });

  async function performRotation(ctx: any) {
    if (!pendingHandoff) return;
    const handoff = pendingHandoff;
    const nextRotationCount = rotationCount + 1;
    const progressMessage = normalizeOneSentence(
      handoff.progressMessage ?? "",
      `${handoff.workUnit}: ${handoff.progress}. Verification: ${handoff.verification}.`,
    );
    const parentSession = ctx.sessionManager.getSessionFile() ?? undefined;
    const handoffText = [
      "# GLLA session handoff",
      "",
      `Created: ${handoff.createdAt}`,
      `Rotation number: ${nextRotationCount}`,
      `Previous session newly introduced input tokens: ${formatTokens(handoff.inputTokens)} / ${formatTokens(handoff.thresholdTokens)}`,
      `Working directory: ${handoff.cwd}`,
      "",
      "## Parent GLLA task (continues; do not mark complete unless its acceptance criteria are met)",
      handoff.parentTask,
      "",
      "## Work unit / checkpoint just completed",
      handoff.workUnit,
      "",
      "## Progress",
      handoff.progress,
      "",
      "## Verification",
      handoff.verification,
      "",
      "## Existing project progress source of truth (no separate rotator ledger)",
      handoff.progressLocation,
      "",
      "## Next unit / selection rule",
      handoff.nextAction,
      "",
      "## Notes and constraints",
      handoff.notes?.trim() || "None supplied.",
      "",
      "## Continuation rules",
      "1. Reconcile this handoff with the repository and the durable GLLA goal state; do not trust claims blindly.",
      "2. Do not repeat the just-finished unit unless verification or current repository/project-tracker state shows it is incomplete.",
      "3. Continue the existing GLLA /goal and the same still-open parent task; do not create a replacement goal.",
      "4. Use the project's existing progress tracker/source of truth to identify the next unprocessed unit. Do not create, update, or depend on a separate rotator-owned task ledger.",
      "5. Keep the parent GLLA task open until its full acceptance contract is satisfied; a single function or sub-unit is not completion of the parent task.",
      "6. Start work immediately: after reconciling the handoff, repository, project tracker, and GLLA state, continue with the next unit without asking the user for permission or waiting for another prompt.",
      "7. Do not respond with a status-only summary. Begin executing the next unit in this fresh session.",
    ].join("\n");

    // Mark the old session as rotated before replacement. If Pi cancels or
    // throws, restore the pending marker so /rotation recover can retry.
    pi.appendEntry(PENDING_ENTRY, { status: "completed", timestamp: Date.now() });
    try {
      const result = await ctx.newSession({
      parentSession,
      setup: async (sessionManager: any) => {
        // Keep a lineage-wide rotation counter in a custom session entry.
        // It survives compaction and is inherited explicitly by each replacement.
        sessionManager.appendCustomEntry(ROTATION_COUNT_ENTRY, { count: nextRotationCount, timestamp: Date.now() });
        // The configured rotation message is a genuine user message in every
        // replacement session, ahead of the progress cue and structured handoff.
        if (rotationMessage) {
          sessionManager.appendMessage({
            role: "user",
            content: [{ type: "text", text: rotationMessage }],
            timestamp: Date.now(),
          });
        }
        sessionManager.appendMessage({
          role: "user",
          content: [{ type: "text", text: `Previous rotation progress: ${progressMessage}` }],
          timestamp: Date.now(),
        });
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
      // The replacement session restores the incremented count from its custom entry.
      // Do not use the old ctx/pi after ctx.newSession() succeeds.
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
        const messageState = rotationMessage ? "; custom rotation message configured" : "; no custom rotation message";
        ctx.ui.notify(`Session rotation #${rotationCount} ${enabled ? "enabled" : "disabled"}: ${formatTokens(inputTokens)} / ${formatTokens(thresholdTokens)} new input tokens (reused context excluded)${due() ? " (rotation required at next item boundary)" : " (optional rotation)"}${messageState}${pending}`, due() ? "warning" : "info");
        return;
      }
      if (action === "now" || action === "rotate" || action === "manual") {
        if (!enabled) {
          ctx.ui.notify("Session rotation is disabled. Use /rotation enable first.", "warning");
          return;
        }
        if (pendingHandoff) {
          ctx.ui.notify("A rotation handoff is already pending.", "warning");
          return;
        }
        // A manual request asks the agent to prepare a truthful, safe GLLA
        // handoff. It does not cut across an active edit or invent progress.
        await ctx.waitForIdle();
        await ctx.sendUserMessage(
          "The user requested a manual session rotation now. Use the glla-session-rotation skill. First inspect the active GLLA /goal and current work. If an operation is in progress or the repository is not at a recoverable point, finish only enough work to reach a safe, meaningful checkpoint. Update the project's existing progress tracker and GLLA state as appropriate. If meaningful work remains in the same /goal, call rotate_session with a complete, accurate handoff and a one-sentence summary; do not start another work unit before rotating. The new session will resume the same /goal. If the goal is actually complete and GLLA should perform its normal audit/completion flow, do not rotate merely because the user requested it; explain why. Do not create a separate task ledger. Keep the user-facing response to at most two sentences.",
          { expandPromptTemplates: true },
        );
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
      if (action === "message") {
        const rawMessage = args.trim().replace(/^message\b/i, "").trim();
        if (!rawMessage) {
          ctx.ui.notify(rotationMessage ? `Rotation message: ${rotationMessage}` : "No custom rotation message configured. Use /rotation message \"your instruction\" or /rotation message clear.", "info");
          return;
        }
        const parsedMessage = parseRotationMessage(rawMessage);
        if (parsedMessage === undefined) {
          ctx.ui.notify('Could not parse the message. Use /rotation message "your instruction" (JSON-style double quotes) or /rotation message clear.', "error");
          return;
        }
        if (parsedMessage.length > 4_000) {
          ctx.ui.notify("Rotation message is too long (maximum 4,000 characters).", "error");
          return;
        }
        rotationMessage = parsedMessage;
        const config = readJson(configPath) ?? {};
        writeJsonAtomic(configPath, { ...config, enabled, thresholdTokens, rotationMessage });
        ctx.ui.notify(rotationMessage ? "Custom user message will be included at the beginning of every new rotation session." : "Custom rotation message cleared.", "info");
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
      ctx.ui.notify('Usage: /rotation [status|now|set 1m|message "your instruction"|message clear|enable|disable|recover]', "info");
    },
  });

  pi.on("resources_discover", async () => ({
    skillPaths: [join(dirname(fileURLToPath(import.meta.url)), "..", "skills")],
  }));
}
