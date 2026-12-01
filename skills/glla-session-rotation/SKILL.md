---
name: glla-session-rotation
description: Work through active GLLA /goal objectives one open frontier item at a time, and decide when to rotate to a fresh Pi session to prevent long-session context degradation.
---

# GLLA session rotation

Use this workflow when an active `pi-goal-list-loop-audit` `/goal` is driving substantial work.

## Work sequentially without creating another task ledger

- Inspect the active `/goal`, its current GLLA task, and the project's existing source of truth for progress (for example, a project checklist, generated inventory, issue tracker, test report, TODO file, or code-level markers).
- Work on one bounded unit inside the current GLLA task at a time. A unit may be one function, one record, one file-level change, or another independently verifiable slice. For a task covering 1,000 functions, normally investigate and fix one function before moving to the next.
- Do **not** create or maintain a separate rotator-owned task list, micro-frontier, JSON ledger, or duplicate checklist. The project's existing progress tracking is authoritative. Update it using the project's established conventions.
- Do not spread partial implementation across unrelated units. Prefer finishing the current unit; when it is unusually large, a meaningful, durable checkpoint is acceptable.
- Record progress and evidence in the project's existing tracker and in GLLA as appropriate. Keep the parent GLLA task open until its actual acceptance criteria are satisfied.
- Never mark the parent GLLA task complete merely because one function or sub-unit is complete.

## Decide when to rotate

The extension tracks newly introduced prompt tokens for the current Pi session, not the full prompt size on every API request. For cache-aware providers it counts uncached `input + cacheWrite` and excludes `cacheRead`, because cache reads are previously-seen context. For providers without cache accounting it counts only the increase in full prompt size between requests; if the prompt gets shorter (typically after compaction), it resets the prompt-size baseline without reducing the accumulated session total. The default consideration threshold is 1,000,000. Compaction does not reset the accumulated counter; a genuinely new session does.

At every meaningful work-unit boundary inside the parent GLLA task:

1. Check `/rotation status` (or use the token count supplied in the session-rotation policy).
2. If the threshold has **not** been reached, decide whether a fresh context is worthwhile. For large repetitive work such as inspecting 1,000 functions, normally prefer one function (or one tightly coupled, independently verifiable slice) per session when that gives a clean boundary. Rotate proactively when a unit is complete and the context contains stale exploration, repeated failed approaches, or accumulated assumptions likely to contaminate the next unit. Otherwise continue.
3. If the threshold has **been reached**, rotation is mandatory at this boundary when meaningful work remains. Do not begin another unit in this session.
4. If the current unit is not yet at a safe boundary when the threshold is crossed, finish it or reach a durable checkpoint first. Never interrupt active edits, tool calls, tests, audits, or inconsistent intermediate changes.
5. If the project's existing tracker shows no remaining units and the parent task is ready for GLLA's normal completion and audit flow, let GLLA finish normally instead of rotating pointlessly.

The threshold is therefore a **decision threshold**, not a hard interruption or an unconditional timer. Below it, rotation is optional. At or above it, finish the current unit or reach a meaningful durable checkpoint, then rotate before starting another unit.

## Execute a rotation

Before rotating:

- Persist the unit's progress in the project's existing tracking source and update GLLA state where appropriate. Do not create a new rotator ledger.
- Ensure the repository is at a recoverable point; include dirty/uncommitted state honestly.
- Identify the next unit from the project's existing source of truth. The next unit may be another function within the same still-open GLLA task.
- Call `rotate_session` with:
  - `parentTask`: the active GLLA task, explicitly noting that it remains open;
  - `workUnit`: the function/subtask/checkpoint just completed or brought to a durable stopping point;
  - `progress`: what changed, including important files or commits;
  - `verification`: tests/checks run and their real outcomes;
  - `progressLocation`: the existing project file, issue, checklist, or other source that records which units are done and what remains. Do not invent a new tracking file;
  - `nextAction`: the next unit to pick up, or the rule for finding it in the existing tracker;
  - `summary`: one sentence (ideally 15–30 words) stating what this session just accomplished and the actual verification result. This becomes the concise previous-rotation progress message in the new session;
  - `notes`: constraints, discoveries, caveats, and anything not obvious from the repository.

After calling the tool, do not start another item in the old session. The extension waits for Pi to settle, creates a child session, injects a structured handoff, and invokes GLLA's `/goal resume` command. The new session must begin executing the next unprocessed unit immediately after reconciling the handoff; do not merely summarize, ask permission, or wait for another user prompt.

In the old session, keep the user-facing final response to **one or two sentences maximum**. State what the just-completed item accomplished and briefly report its verification outcome. Do not narrate the rotation, repeat the handoff, or provide a long progress report.

## Fresh-session behavior

Pi creates a genuinely new session, so the normal system prompt, project instructions, and discovered skills are loaded again; this extension does not copy the old conversation transcript. At the start of every rotation, the extension first inserts the user's configured `/rotation message` (if one is set), then a one-sentence progress message from the previous session, followed by the structured handoff. Treat the configured message as an additional user instruction for every replacement session. Reconcile the handoff with the repository, the project's existing progress tracker, and GLLA state. Verify the reported unit/checkpoint, then immediately resume the same goal and continue the same still-open parent task at the next unit indicated by the project's source of truth. Do not restart from the first function, create a new goal, or ask the user for permission. Do not create or maintain any rotator-owned micro-task list.

## Manual rotation

When the user invokes `/rotation now`, treat it as an explicit request to rotate the active GLLA `/goal` at the next safe boundary. Finish or checkpoint only enough work to make the repository recoverable, update the project's existing progress tracker, then call `rotate_session` with a truthful handoff if meaningful work remains. Do not interrupt active edits or invent progress. If the goal is genuinely complete and GLLA should perform its normal audit/completion flow, do not rotate pointlessly.

## Compaction coexistence

GLLA's existing compactor remains enabled and independent. If compaction occurs before a safe rotation boundary, continue normally; the cumulative session token counter remains above threshold, so rotation is still required after the current item is completed. Do not disable compaction or attempt to replace its supervisor.
