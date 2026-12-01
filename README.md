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
- The counter survives compaction within the session and resets in a genuinely new session.
- For local OpenAI-compatible servers that report the full prompt on every request but do not expose cache accounting, the extension uses prompt-size deltas. Example: requests reporting 30k, 35k, and 42k input tokens contribute 30k + 5k + 7k = 42k, not 107k. If compaction reduces the prompt to 12k, that becomes the new baseline; the next 14k request contributes another 2k.
- The threshold is a **decision threshold**, not an automatic rotation timer. Below it, the model may rotate proactively at a good completed-item boundary or continue. At/above it, the model must finish the current item and rotate before starting another open item. It never interrupts a running tool or edit.
- Once the model records a completed item and calls `rotate_session`, the extension waits for Pi to settle, creates a child session, injects a structured handoff, and invokes `/goal resume` immediately. The replacement session starts the next open item without waiting for another user prompt. The old session responds with at most 1–2 concise sentences describing the item just completed and its verification outcome.
- GLLA's compactor remains enabled. Compaction and session rotation are separate mechanisms.

## Commands

```text
/rotation status       Show current session input-token count and whether rotation is optional or required
/rotation set 1m       Set threshold (k, m, and g suffixes supported)
/rotation enable       Enable automatic rotation
/rotation disable      Disable automatic rotation
/rotation recover      Complete a handoff left pending by an interrupted rotation
```

The threshold can also be configured in `~/.pi/agent/session-rotator.json`:

```json
{
  "enabled": true,
  "thresholdTokens": 1000000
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

- Use this with GLLA `/goal`. The skill directs the model to work through one open frontier item at a time and rotate only after an item reaches a durable stopping point.
- The extension does not decide whether a task is complete. The model uses the `glla-session-rotation` skill to work one frontier item at a time and decide whether to rotate. Below the threshold, rotation is optional; at/above it, rotation is required at the next safe item boundary if open items remain. The model must record the task in GLLA and provide an honest verification summary before calling `rotate_session`.
- The extension deliberately does not disable or replace GLLA compaction.
- Usage totals depend on provider usage metadata. For providers with cache accounting, reused cache-read tokens are excluded. For providers without cache accounting (common with local OpenAI-compatible servers), the extension estimates newly introduced tokens from the increase in prompt size between requests; after compaction or a shorter context it resets the prompt-size baseline. This avoids repeatedly counting the entire conversation, but the delta is necessarily approximate if the provider does not expose per-message token counts.
- The new session is linked to its parent. Its initial handoff is reconciled against the repository and GLLA state before immediately continuing the next open item. The old session gives the user only a 1–2 sentence completion note when rotating.

## Compatibility

Written against the current Pi extension API (`ctx.newSession`, `agent_before_settle`, `agent_settled`, `message_end`, and `resources_discover`). Pi's `ctx.newSession()` is only available through command context, so the extension defers the actual switch through an internal slash command after the agent has settled.
