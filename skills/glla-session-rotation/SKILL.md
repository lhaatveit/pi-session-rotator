---
name: glla-session-rotation
description: Work through active GLLA /goal objectives one open frontier item at a time, and decide when to rotate to a fresh Pi session to prevent long-session context degradation.
---

# GLLA session rotation

Use this workflow when an active `pi-goal-list-loop-audit` `/goal` is driving substantial work.

## Work one frontier item at a time

- Inspect the active goal and its tracked task/frontier state before choosing work.
- Select one open item and carry it to a stable, independently verifiable stopping point.
- Do not spread partial implementation across several open items or bounce between unrelated tasks.
- Record the item's actual progress and evidence in GLLA's durable state before moving on.
- Do not submit a whole-goal completion claim merely because one item is complete.

## Decide when to rotate

The extension tracks newly introduced prompt tokens for the current Pi session, not the full prompt size on every API request. For cache-aware providers it counts uncached `input + cacheWrite` and excludes `cacheRead`, because cache reads are previously-seen context. For providers without cache accounting it counts only the increase in full prompt size between requests; if the prompt gets shorter (typically after compaction), it resets the prompt-size baseline without reducing the accumulated session total. The default consideration threshold is 1,000,000. Compaction does not reset the accumulated counter; a genuinely new session does.

At every completed frontier-item boundary:

1. Check `/rotation status` (or use the token count supplied in the session-rotation policy).
2. If the threshold has **not** been reached, decide whether a fresh context is worthwhile. Rotate proactively when the item is a natural milestone, the context contains substantial stale exploration or failed attempts, or a clean next task would benefit from a fresh start. Otherwise continue to the next open item in the same session.
3. If the threshold **has** been reached, rotation is mandatory at this boundary when other open frontier items remain. Do not begin another item in this session.
4. If the current item is not yet at a safe boundary when the threshold is crossed, finish it first. Never interrupt active edits, tool calls, tests, audits, or inconsistent intermediate changes.
5. If no open items remain, let GLLA perform its normal goal completion and audit flow; do not rotate just for the sake of rotating.

The threshold is therefore a **decision threshold**, not a hard interruption or an unconditional timer. Below it, rotation is optional. At or above it, finish the current item and rotate before starting another.

## Execute a rotation

Before rotating:

- Persist the item's status/evidence through GLLA.
- Ensure the repository is at a recoverable point; include dirty/uncommitted state honestly.
- Identify the next open frontier item.
- Call `rotate_session` with:
  - `completedItem`: the exact item just completed;
  - `progress`: what changed, including important files or commits;
  - `verification`: tests/checks run and their real outcomes;
  - `nextAction`: the next open item to work on;
  - `notes`: constraints, discoveries, caveats, and anything not obvious from the repository.

After calling the tool, do not start another item in the old session. The extension waits for Pi to settle, creates a child session, injects a structured handoff, and invokes GLLA's `/goal resume` command. The new session must begin executing the next open frontier item immediately after reconciling the handoff; do not merely summarize, ask permission, or wait for another user prompt.

In the old session, keep the user-facing final response to **one or two sentences maximum**. State what the just-completed item accomplished and briefly report its verification outcome. Do not narrate the rotation, repeat the handoff, or provide a long progress report.

## Fresh-session behavior

The new session receives a handoff, not the old conversation transcript. Reconcile it with the repository and GLLA state. Verify that the previous item really is complete, then immediately continue the same goal with the next open item. Do not ask the user for permission or wait for another prompt. Never create a new goal to replace the active one.

## Compaction coexistence

GLLA's existing compactor remains enabled and independent. If compaction occurs before a safe rotation boundary, continue normally; the cumulative session token counter remains above threshold, so rotation is still required after the current item is completed. Do not disable compaction or attempt to replace its supervisor.
