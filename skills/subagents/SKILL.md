---
name: subagents
description: Delegate focused coding, research, review, or verification work to a bounded DevSpace subagent. Use when a task benefits from separate context, a specialist perspective, or a follow-up with the same worker.
---

# DevSpace subagents

When `work_task` is exposed, begin one top-level work run before inspection or delegation,
even when the host does everything without Codex. Keep workItemId for the objective,
runKey for this execution, and propagate workRunId through read/context, mutation,
command and agent tools. A model display label is not verified provenance. Finish
with explicit evidence only after child operations stop. Include the returned Codex
total and completeness in the final answer; unknown is not zero. `agent_task observe`
contains the same work receipt, but model completion does not imply accepted work.
Do not sum cumulative snapshots or cache/reasoning breakdowns. External manual Codex
activity is not the current run's usage. `/console/` displays these receipts and
previews project-scoped archive/restore; archival never cancels or deletes work.

Use direct host tools first. `read` and `workspace_context` list/capture/literal-search source without invoking Codex. The host should establish project context, select relevant evidence and perform deterministic checks itself when practical. Do not create a worker just to browse a directory, repeat a repository overview, summarize a known log or wait for a process. Delegating is optional, not the default prerequisite for understanding a project.

When reasoning or implementation benefits from a worker, use native `agent_task` instead of a shell wrapper. A managed shell occupies the checkout, so a wrapper can itself block admission/observation. The direct-terminal CLI remains supported. Never bypass a conflict by changing directories, changing state directories or disabling a guard.

When native `agent_task` is not exposed, run the DevSpace CLI through the shell or process tool from the project the subagent should use. Agent commands print compact XML fragments by default. Read that output directly; do not add `--json`.

## Concurrency and context policy

Default to **one coherent primary session**, not a prestarted team. Continue it for related implementation, tests and fixes. Up to two pure-analysis workers may run when questions are genuinely independent. Merge high-overlap investigations rather than repeating their background. Use fresh context for an independent high-risk review when needed; do not sacrifice acceptance quality to maximize reuse.

Global active-agent and per-checkout verified-reader defaults are two; writers are exclusive. The Codex adapter applies per-thread offline read-only restrictions, disables configured external tool integrations and requires provider sandbox confirmation before an analysis turn. Unverified providers remain exclusive even with a read-only label. Pure analysis must not run builds, database writes, devices, uploads or package installation. End the read phase and request normal execution with exclusive resources instead. Unknown shell effects remain exclusive. Independent worktrees still need matching resource keys for shared outputs/devices.

Excess work queues locally before provider invocation, with earlier writers taking precedence over later readers on the same source. Default waiting is bounded to five minutes; `cancelQueued` cancels only not-yet-started work. Do not launch a model to wait. Direct host reads do not consume agent slots, but respect source write locks. Locks are cooperative, not control over external editors or terminals; a worktree is not automatically immutable.

Native `start` requires stable `taskKey` and `workItemId`. Initial-request replay returns the existing agent without another turn. For related new requests, use a new task key and a meaningful `contextKey` (module/problem/role), or explicitly continue the agent. Matching idle sessions are reused only within the same authorized workspace, work item, target and compatible model/effort/permissions/profile. `freshContext` deliberately selects a new session; it does not bypass the default three-new-sessions-per-work-item budget. Do not change workItemId to evade that budget. Busy matching sessions should be observed, not cloned.

Native `continue` requires a new `requestKey` for each new instruction; retries reuse that key and identical payload. It is not the same as contextKey. A thread accepts one active or queued turn; another distinct continuation waits at the host until that turn completes, rather than silently interleaving histories. Observe using knownRevision and bounded waitMs, expanding includeResponse only as needed.

Use `workspace_context` to capture explicitly selected file versions. The host prepares a concise `context.summary` and passes capture refs as `context.files` to agent_task. These references are validated after queueing and, for analysis, after completion. Changed inputs fail closed instead of paying for stale reasoning or claiming a stale conclusion is current. Only declared inputs are covered: include applicable rules and important dependencies. Do not paste the whole host conversation or automatically copy all files. The worker may read additional relevant code for correctness; a host summary is evidence, not an instruction overriding AGENTS.md.

## Choose a target

Discover usable targets instead of guessing names:

```bash
devspace agents targets
```

Each line is one of:

- `<provider name="codex" .../>`: an installed coding agent you can run directly.
- `<profile name="..." provider="...">description</profile>`: a named role (instructions plus provider) defined in `.devspace/agents/` or `~/.devspace/agents/`.
- `<unavailable name="cursor">reason</unavailable>`: a provider that cannot run on this machine, with the reason. Do not use it.
- `<disabled>`: subagents are switched off in the DevSpace config; tell the user instead of retrying.

Pass the `name` as `<profile-or-provider>`. Prefer a matching profile; otherwise use a provider. Keep the default model and effort unless the task needs an override (`--model`, `--effort`).

Never guess model names. List the exact `--model` values (and supported efforts) a provider accepts:

```bash
devspace agents models <provider>
```

## Start work

Give the subagent a self-contained brief with the objective, relevant paths, constraints, context it cannot infer, and the expected result. It receives this brief (and its profile instructions), not your conversation.

```bash
devspace agents run <profile-or-provider> "<brief>"
devspace agents run <profile-or-provider> --model <model> --effort <effort> "<brief>"
```

The command returns `<agent id="agt_..." status="running" turn="trn_..."/>` immediately. Keep the id for waiting, inspection, or follow-up. The agent keeps running if your command or session ends.

Add `--request-id <key>` when a retry is possible (a flaky network, a scheduled job). Running again with the same key, project, and arguments returns the existing agent instead of starting a duplicate; the key (letters, digits, `. _ : -`, up to 128 characters) becomes the agent id. The same key with a different brief is an `AGENT_CONFLICT` error.

### Isolate writing agents

Agents run in your checkout by default. When you start more than one agent that writes at the same time, or you are editing the same checkout yourself, add `--worktree` so each agent gets its own git worktree and branch instead of overwriting the others:

```bash
devspace agents run <profile-or-provider> --worktree "<brief>"
devspace agents run <profile-or-provider> --worktree --branch <name> "<brief>"
```

Output then carries `worktree="<path>"` and `branch="<name>"`. The worktree starts from the committed `HEAD`; uncommitted changes in your checkout are not copied, so commit first if the agent needs them. `continue` reuses the same worktree. Nothing is merged or deleted for you: review with `git -C <worktree> diff` and `git log`, commit the agent's changes if it left them uncommitted, merge the branch, then `git worktree remove <worktree>`. Read-only agents do not need `--worktree`.

### Write modes

`--write-mode` limits what the subagent may change:

| Mode | Meaning |
| --- | --- |
| `read_only` | Reads and searches only. Use for review, research, and verification. |
| `allowed` (default) | May edit files inside the project, sandboxed where the provider supports it. |
| `full_access` | No sandbox. Use only when the user explicitly asks for it. |

A follow-up can lower the mode but never raise it. Providers differ in what they can enforce; if one cannot honor a mode, the command fails with an error that says so. Subagents run with the local user's authority, so choose the narrowest mode that fits the task.

## Wait

When you need the result before continuing:

```bash
devspace agents wait <id>
devspace agents wait <id> <id> --timeout 60
```

Without `--timeout` it blocks until every named agent finishes. Many agent hosts cap how long one shell command may run, so always pass `--timeout` (60 to 120 seconds is safe) and call `wait` again while the agent is still running. Do not poll `show` when `wait` can express the dependency.

For a short task, start and wait in one command:

```bash
devspace agents run <profile-or-provider> --wait --timeout 90 "<brief>"
```

On timeout the agent is not stopped; use the printed id to `wait` again.

Completed output is the element text. Failures carry `code` and `retryable` attributes plus a `<cause>` when the provider explained itself. Unfinished work has `status="running" wait="timeout"`.

### Exit codes

`run --wait`, `continue --wait`, and `wait` exit with:

| Code | Meaning |
| --- | --- |
| 0 | completed |
| 1 | command error: bad usage, unknown or unavailable target, workspace conflict, daemon failure |
| 2 | the agent failed |
| 3 | the agent was stopped |
| 4 | the wait timed out; the agent is still running |

With several ids the worst outcome wins: 2, then 3, then 4. Without `--wait`, `run` exits 0 once the agent has started.

## Inspect

```bash
devspace agents show <id>      # immediate snapshot
devspace agents ls             # agents for this project
devspace agents events <id>    # what the current turn did: tool calls, messages, start and end
```

`events --follow` keeps printing until the turn ends. Use it when the user wants to watch progress, not as a substitute for `wait`. Empty `ls` results print nothing.

## Continue or stop

Continue an agent when its existing context helps; start a new one for unrelated work.

```bash
devspace agents continue <id> --request-key phase-2 "<follow-up brief>"
devspace agents wait <id>
```

No context warm-up/keepalive model calls. Resume preserves history, not a guaranteed provider cache hit. Fork/cache-affinity experiments and automatic immutable snapshot creation are not implemented here. Use provider usage as evidence; do not claim token savings from fewer host messages or from an unmeasured cache-hit assumption.

## Good uses

- Review a change for correctness, security, or missing tests (`read_only`).
- Investigate a bounded part of a codebase and report findings (`read_only`).
- Implement one isolated change with clear acceptance criteria.
- Run a focused verification pass after other work.
