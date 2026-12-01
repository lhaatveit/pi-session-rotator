# Pi Session Rotator for GLLA

A small, independent Pi extension and skill for rotating to a fresh session while continuing the same GLLA `/goal`. It does not modify GLLA and is designed to coexist with GLLA's auto-compactor.

## Install

Extract this directory into `~/.pi/agent/`, preserving the directory structure:

```sh
mkdir -p ~/.pi/agent/extensions ~/.pi/agent/skills
cp extensions/session-rotator.ts ~/.pi/agent/extensions/session-rotator.ts
cp -r skills/glla-session-rotation ~/.pi/agent/skills/
```

Reload Pi (`/reload`) or restart it. Install/load this extension **after** GLLA so its `agent_before_settle` hook can override GLLA's queued continuation when a rotation has been requested.

## Defaults

- Cumulative input-token threshold: **1,000,000 per Pi session**.
- Counts newly introduced prompt tokens, not repeated full-context request totals. For cache-aware providers it adds uncached `input + cacheWrite` and excludes `cacheRead` (reused history). For providers that report only full prompt size, it counts the increase from the previous request and resets the baseline when prompt size drops after compaction. `cacheWrite1h` is a subset of `cacheWrite` and is not double-counted.
- The input-token counter survives compaction within the session and resets in a genuinely new session. A separate rotation counter follows the parent/child rotation lineage and is preserved in a non-context custom session entry.
- For local OpenAI-compatible servers that report the full prompt on every request but do not expose cache accounting, the extension uses prompt-size deltas. Example: requests reporting 30k, 35k, and 42k input tokens contribute 30k + 5k + 7k = 42k, not 107k. If compaction reduces the prompt to 12k, that becomes the new baseline; the next 14k request contributes another 2k.
- The threshold is a **decision threshold**, not an automatic rotation timer. Below it, the model may rotate proactively at a useful work-unit boundary or continue. At/above it, the model must finish the current bounded unit (or reach a durable checkpoint) and rotate before starting another unit. It never interrupts a running tool or edit.
- A GLLA task can span many sessions. For large enumerated work such as fixing 1,000 functions, the model normally handles one function or one tightly coupled slice, updates the project's existing progress tracker, and considers rotating. The parent GLLA task remains open until its real acceptance criteria are satisfied.
- The rotator does **not** create or maintain a separate task list, micro-frontier, or progress ledger. The project itself remains the source of truth for completed and pending work. The handoff contains only the parent task, the just-finished unit/checkpoint, verification, the location of the existing progress tracker, and the next unit/selection rule.
- Once the model records progress in the project's existing tracking source and calls `rotate_session`, the extension waits for Pi to settle, creates a child session, injects a short handoff, and invokes `/goal resume` immediately. The replacement session reconciles the project tracker and continues the same still-open task without waiting for another user prompt. The old session responds with at most 1–2 concise sentences describing the unit just finished and its verification outcome.
- `/rotation now` is the manual trigger. It sends an instruction to the agent to use the rotation skill, finish or checkpoint only enough work to reach a safe boundary, update the project's existing progress source, then call `rotate_session`. It does not cut off an in-progress edit or fabricate a handoff. It is intended for an active GLLA `/goal`.
- The footer status displays `rotate #N`, where `N` is the number of successful rotations in the current parent/child session lineage. The count increments only when a replacement session is successfully created; it is stored as extension metadata, not in the LLM context, and survives compaction.
- GLLA's compactor remains enabled. Compaction and session rotation are separate mechanisms.

## Commands

```text
/rotation status       Show rotation number, current session input-token count, and whether rotation is optional or required
/rotation now          Ask the agent to reach a safe checkpoint and rotate the active GLLA /goal
/rotation set 1m       Set threshold (k, m, and g suffixes supported)
/rotation message "Focus on making a meaningful improvement to the Ghidra project"
                       Add a user-style instruction at the start of every replacement session
/rotation message     Show the current custom message
/rotation message clear
                       Remove the custom message
/rotation enable       Enable automatic rotation
/rotation disable      Disable automatic rotation
/rotation recover      Complete a handoff left pending by an interrupted rotation
```

The threshold can also be configured in `~/.pi/agent/session-rotator.json`:

```json
{
  "enabled": true,
  "thresholdTokens": 1000000,
  "rotationMessage": "Focus on making a meaningful improvement to the Ghidra project"
}
```

A project-local `.pi/session-rotator.json` overrides the global file. Example:

```json
{
  "enabled": true,
  "thresholdTokens": 750000
}
```

## Operational notes

- Use this with GLLA `/goal`. The skill directs the model to work one bounded unit inside the current GLLA task at a time. For a large function-by-function task, the natural unit is usually one function; the model makes meaningful progress, records it in the project's own tracker, then decides whether the context is ready for rotation. It can rotate after one function even though the parent GLLA task remains open.
- The extension does not decide whether a unit or task is complete. The model uses the `glla-session-rotation` skill, the project's existing progress tracker, and GLLA state to decide when it has made meaningful progress and reached a good stopping point. Below the threshold, rotation is optional; at/above it, rotation is required at the next safe unit boundary if work remains. The model must update the project's existing progress source and provide honest verification before calling `rotate_session`.
- The extension deliberately does not disable or replace GLLA compaction.
- Usage totals depend on provider usage metadata. For providers with cache accounting, reused cache-read tokens are excluded. For providers without cache accounting (common with local OpenAI-compatible servers), the extension estimates newly introduced tokens from the increase in prompt size between requests; after compaction or a shorter context it resets the prompt-size baseline. This avoids repeatedly counting the entire conversation, but the delta is necessarily approximate if the provider does not expose per-message token counts.
- The new session is linked to its parent and loads Pi's regular system prompt and skills. If configured, `rotationMessage` is inserted as a user message at the beginning of every replacement session. The extension also inserts a one-sentence summary of the previous rotation and the structured handoff before automatically resuming `/goal`. The handoff is reconciled against the repository, the project's existing progress tracker, and GLLA state before continuing the same parent task. No rotator-owned task ledger is created. The old session gives the user only a 1–2 sentence work-unit note when rotating.

## Compatibility

Written against the current Pi extension API (`ctx.newSession`, `agent_before_settle`, `agent_settled`, `message_end`, and `resources_discover`). Pi's `ctx.newSession()` is only available through command context, so the extension defers the actual switch through an internal slash command after the agent has settled.
