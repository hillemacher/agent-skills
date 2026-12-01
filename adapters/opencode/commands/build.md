---
description: Implement tasks incrementally — build, test, verify, commit. Add "auto" to run the whole plan in one approved pass.
---

Invoke the incremental-implementation skill alongside test-driven-development.

**Ticket context.** When the current work belongs to a Jira ticket, the `ticket-work-folders` instruction takes precedence over the default artifact paths documented in this file: write and look up all spec, plan, and task-list artifacts under the ticket's work folder (`.opencode/work/<TICKET-ID>/`), mirroring the default layout. Without a ticket context, the default paths apply unchanged.

## Modes

- **`/build`** — implement the *next* pending task, then stop (careful, one slice at a time).
- **`/build auto`** — generate the plan if needed, get a single approval, then implement *every* task without stopping between them.

`$ARGUMENTS` selects the mode. Treat `auto` (canonical) or `all` as autonomous mode; anything else (or empty) is the default single-task mode. Note: autonomous mode is not faster *per task* — it runs the same test-driven loop — it only removes the human stepping *between* tasks.

## Specification and task handoff (both modes)

Resolve the approved specification through the `spec-driven-development` handoff: an explicit user selection takes precedence, then the source recorded in the plan, then an approved single-capability `.opencode/spec/SPEC.md`. If the default file is a capability-map index, require an explicit module selection from the user or plan, resolve its approved specification path, and check its dependencies. An explicitly identified external specification (readable approved artifact id/link or path) is accepted without a duplicate default file. Never treat the capability map alone, an arbitrary document, or an unapproved module spec as implementation requirements. A delta spec under `.opencode/spec/changes/` is used only when the user selects it or the plan records it; if the user asks to build a follow-up change without naming one, consider only deltas whose `Status:` line is not `implemented`, and ask which change to build when more than one remains.

Read the plan's recorded specification source, selected module, and task list target. If the requested work disagrees with an existing incomplete plan, stop to resolve the mismatch rather than replacing it. If a source is absent, unreadable, or not approved, request the missing source or `/spec`; do not invent requirements. If the plan names an external tracker, read and update its task items; do not require or create `.opencode/tasks/todo.md`. If that tracker is unavailable or unauthorized, report the blocker rather than changing targets.

## Default: one task

If no plan exists, request `/plan` or `/build auto` before implementing. Otherwise pick the next pending task from the plan's recorded task list target. Then:

1. Read the task's acceptance criteria
2. Load relevant context (existing code, patterns, types)
3. Write a failing test for the expected behavior (RED)
4. Implement the minimum code to pass the test (GREEN)
5. Run the full test suite to check for regressions
6. Run the build to verify compilation
7. Commit with a descriptive message
8. Mark the task complete in the recorded task list target and stop

## Autonomous: the whole plan (`/build auto`)

Use this once a spec exists and you want to collapse plan + build into one run. It removes the manual stepping between tasks — **not** the verification. Every task still earns a passing test and its own commit.

1. **Require an approved spec.** Resolve the specification source and module using the handoff above. Accept the selected module specification or explicitly identified external approved specification; the default file is not mandatory when those sources are used.
2. **Establish a clean baseline.** Run `git status --porcelain`. If there are uncommitted changes outside the explicitly identified planning artifacts (the selected spec or external spec files, the capability-map index if applicable, `.opencode/tasks/plan.md`, and the selected task list file when local), stop and ask the user to commit, stash, or confirm how to handle them. Autonomous per-task commits must not absorb unrelated local work, or the clean-rollback guarantee breaks.
3. **Plan if needed.** If there is no `.opencode/tasks/plan.md`, invoke the planning-and-task-breakdown skill with the resolved specification source, selected module, and designated task list target. Record that handoff in the new plan.
4. **Single checkpoint.** Present the full plan and wait for an unambiguous affirmative (e.g. "approve", "go", "yes"). Treat hedged responses ("looks reasonable", "I guess") as **not** approved. This is the only human gate — after approval, run autonomously. If you generated `.opencode/tasks/plan.md`, commit it as a single preparatory commit now so it doesn't bleed into the first task's commit.
5. **Execute every task in dependency order.** Use each task's declared dependencies; if they aren't explicit, execute in the order the plan lists them. For each task, run the full default loop above (RED → GREEN → regression → build → commit → mark complete). Update completion in the recorded task list target. Stage only the files that task touched plus any local task-status update — never `git add -A` blindly — and make one commit per task so any point is a clean rollback.
6. **Stop and ask the user** (do not push through) when:
   - a test can't be made to pass or the build breaks without an obvious fix → follow the debugging-and-error-recovery skill
   - the spec is ambiguous, or a task needs a decision the spec doesn't cover
   - a task is high-risk or irreversible — auth/permission changes, destructive data migrations, payments, deletions, deploys, anything touching secrets, **or anything you can't undo with `git revert`** → follow the doubt-driven-development skill and get explicit sign-off before continuing

   After the user resolves a blocker, they re-invoke `/build auto` — it resumes from the next pending task.
7. **Summarize at the end:** tasks completed, tests added, commits made, and anything skipped, flagged, or left for the user.

If any step fails, follow the debugging-and-error-recovery skill.
