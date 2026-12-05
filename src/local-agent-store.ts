import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Result, type Result as BetterResult } from "better-result";
import { openDatabase, transaction, type DatabaseHandle } from "./db/client.js";
import { unsafeNarrow } from "./unsafe-narrow.js";
import { AgentConflictError, AgentStoreError, isProgrammerDefect } from "./local-agent-errors.js";
import type { LocalAgentTurnEvent, LocalAgentTurnEventBody } from "./local-agent-events.js";
import { validateAgentId } from "./local-agent-id.js";
import type { LocalAgentDriverKind } from "./local-agent-provider.js";
import type { LocalAgentWriteMode } from "./local-agent-runtime.js";

export type LocalAgentStatus = "starting" | "queued" | "running" | "idle" | "error" | "stopped";

import { recordAgentUsage, readAgentUsage, type AgentUsageObservation } from "./agent-usage.js";
import { decodeAgentProgress, type AgentActivity, type AgentProgress } from "./agent-progress.js";
export type LocalAgentTurnStatus = "running" | "completed" | "failed" | "stopped";
export type AgentControlState = "devspace_active" | "interrupting" | "desktop_pending" | "desktop_owned" | "reconcile_required" | "terminal";

export interface AgentControlEvent {
  sequence: number;
  eventType: string;
  state: AgentControlState;
  providerThreadId?: string;
  providerTurnId?: string;
  createdAt: string;
}

export interface LocalAgentRecord {
  progress?: AgentProgress;
  id: string;
  workspaceId?: string;
  /** The checkout the agent belongs to; it scopes `ls`, `show`, and `continue`. */
  workspaceRoot: string;
  /** Set for `--worktree` agents: the isolated checkout they run in, on `branch`. */
  worktreePath?: string;
  branch?: string;
  profileName: string;
  providerInstanceId: string;
  driver: LocalAgentDriverKind;
  model?: string;
  effort?: string;
  writeMode: LocalAgentWriteMode;
  providerSessionId?: string;
  status: LocalAgentStatus;
  latestResponse?: string;
  error?: string;
  errorCode?: string;
  errorRetryable?: boolean;
  errorDetail?: string;
  latestTurnId?: string;
  createdAt: string;
  updatedAt: string;
  contextKey?: string;
  contextSignature?: string;
  workItemId?: string;
  recoveryType?: "fresh_thread_handoff";
  parentProviderSessionId?: string;
  controlState: AgentControlState;
  providerTurnId?: string;
  controlRevision: number;
}

export interface CreateLocalAgentRecordInput {
  id?: string;
  workspaceId?: string;
  workspaceRoot: string;
  profileName: string;
  providerInstanceId: string;
  driver: LocalAgentDriverKind;
  model?: string;
  effort?: string;
  contextKey?: string;
  contextSignature?: string;
  workItemId?: string;
  writeMode?: LocalAgentWriteMode;
  dispatchSignature?: string;
}

export interface CreatedLocalAgentRecord {
  record: LocalAgentRecord;
  created: boolean;
}

export class LocalAgentDispatchConflictError extends Error {}

export interface LocalAgentTurnRecord {
  /** Store row identity; never leaves the daemon. */
  id: number;
  /** App-owned turn identity shown to hosts and attached to turn events. */
  turnId: string;
  agentId: string;
  prompt: string;
  status: LocalAgentTurnStatus;
  response?: string;
  error?: string;
  errorCode?: string;
  errorRetryable?: boolean;
  errorDetail?: string;
  createdAt: string;
  completedAt?: string;
}

export interface BeginLocalAgentTurnInput {
  turnId: string;
  prompt: string;
  model?: string;
  effort?: string;
  writeMode?: LocalAgentWriteMode;
}

export type FinishLocalAgentTurnInput =
  | { status: "completed"; response?: string; providerSessionId?: string; contextSignature?: string }
  | { status: "failed"; error: string; errorCode: string; errorRetryable: boolean; errorDetail?: string }
  | { status: "stopped"; error?: string; errorCode?: string; errorRetryable?: boolean; errorDetail?: string };

export interface BegunLocalAgentTurn {
  agent: LocalAgentRecord;
  turn: LocalAgentTurnRecord;
}

export interface LocalAgentWorkspaceScope {
  workspaceId?: string;
  workspaceRoot: string;
}

export interface LocalAgentListScope {
  workspaceId?: string;
  workspaceRoot?: string;
}

interface LocalAgentRow {
  progress: string | null;
  id: string;
  workspace_id: string | null;
  workspace_root: string;
  profile_name: string;
  provider_instance_id: string;
  driver: LocalAgentDriverKind;
  model: string | null;
  effort: string | null;
  write_mode: string;
  dispatch_signature: string | null;
  worktree_path: string | null;
  branch: string | null;
  provider_session_id: string | null;
  status: string;
  latest_response: string | null;
  error: string | null;
  error_code: string | null;
  error_retryable: string | null;
  error_detail: string | null;
  latest_turn_id: string | null;
  created_at: string;
  updated_at: string;
  context_key: string | null;
  context_signature: string | null;
  work_item_id: string | null;
  recovery_type: string | null;
  parent_provider_session_id: string | null;
  control_state: string;
  provider_turn_id: string | null;
  control_revision: number;
}

interface LocalAgentTurnRow {
  id: number;
  turn_id: string;
  agent_id: string;
  prompt: string;
  status: string;
  response: string | null;
  error: string | null;
  error_code: string | null;
  error_retryable: string | null;
  error_detail: string | null;
  created_at: string;
  completed_at: string | null;
}

interface LocalAgentTurnEventRow {
  seq: number;
  type: string;
  data: string;
  created_at: string;
}

// Older turns keep their history row but drop their event log.
const TURNS_WITH_EVENTS_PER_AGENT = 20;

export class LocalAgentStore {
  private readonly database: DatabaseHandle;

  constructor(readonly stateDir: string) {
    this.database = openDatabase(stateDir);
  }

  recordUsageResult(agentId: string, usage: AgentUsageObservation): BetterResult<void, AgentStoreError> {
    return storeResult("usage", () => recordAgentUsage(this.database.sqlite, agentId, usage));
  }

  usage(agentId: string) { return readAgentUsage(this.database.sqlite, agentId); }

  controlEvents(agentId: string, limit = 40): AgentControlEvent[] {
    const rows = this.database.sqlite.prepare(`select sequence,event_type,control_state,provider_thread_id,provider_turn_id,created_at
      from agent_control_events where agent_id=? order by sequence desc limit ?`).all(agentId, Math.max(1, Math.min(100, limit))) as Array<{
        sequence: number; event_type: string; control_state: string; provider_thread_id: string | null; provider_turn_id: string | null; created_at: string;
      }>;
    return rows.reverse().map((row) => ({ sequence: row.sequence, eventType: row.event_type,
      state: readControlState(row.control_state), providerThreadId: row.provider_thread_id ?? undefined,
      providerTurnId: row.provider_turn_id ?? undefined, createdAt: row.created_at }));
  }

  setControlState(agentId: string, state: AgentControlState, providerTurnId: string | null, eventType: string): LocalAgentRecord {
    return transaction(this.database.sqlite, () => {
      const current = this.getById(agentId);
      if (!current) throw new Error(`Unknown subagent id: ${agentId}`);
      const now = new Date().toISOString();
      this.database.sqlite.prepare(`update local_agent_sessions set control_state=?,provider_turn_id=?,control_revision=control_revision+1,updated_at=? where id=?`)
        .run(state, providerTurnId, now, agentId);
      this.database.sqlite.prepare(`insert into agent_control_events(agent_id,event_type,control_state,provider_thread_id,provider_turn_id,created_at)
        values(?,?,?,?,?,?)`).run(agentId, eventType, state, current.providerSessionId ?? null, providerTurnId, now);
      return this.getById(agentId)!;
    }, "immediate");
  }

  reserveControlRequest(agentId: string, requestKey: string, requestHash: string, action: string): unknown | undefined {
    return transaction(this.database.sqlite, () => {
      const old = this.database.sqlite.prepare(`select request_hash,status,receipt from agent_control_requests where agent_id=? and request_key=?`)
        .get(agentId, requestKey) as { request_hash: string; status: string; receipt: string | null } | undefined;
      if (old) {
        if (old.request_hash !== requestHash) throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId,
          operation: "control_identity", retryable: false, message: "Control request key already belongs to a different request." });
        if (old.status === "completed" && old.receipt) return JSON.parse(old.receipt);
        if (old.status === "rejected") throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId,
          operation: "control_rejected", retryable: false, message: "The prior control request was rejected and will not be replayed." });
        throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId, operation: "control_reconciliation", retryable: false,
          message: "The prior control request has no confirmed result. Reconcile the active turn; it will not be replayed automatically." });
      }
      const now = new Date().toISOString();
      this.database.sqlite.prepare(`insert into agent_control_requests(agent_id,request_key,request_hash,action,status,created_at,updated_at)
        values(?,?,?,?,?,?,?)`).run(agentId, requestKey, requestHash, action, "pending", now, now);
      return undefined;
    }, "immediate");
  }

  completeControlRequest(agentId: string, requestKey: string, receipt: unknown, status: "completed" | "rejected" | "reconcile_required" = "completed"): void {
    this.database.sqlite.prepare(`update agent_control_requests set status=?,receipt=?,updated_at=? where agent_id=? and request_key=?`)
      .run(status, JSON.stringify(receipt), new Date().toISOString(), agentId, requestKey);
  }

  recordActivityResult(agentId: string, activity: AgentActivity): BetterResult<void, AgentStoreError> {
    return storeResult("activity", () => {
      const record = this.getById(agentId);
      if (!record || record.status !== "running" || !record.progress) return;
      const now = new Date().toISOString();
      const next = decodeAgentProgress({ ...record.progress, phase: activity.phase,
        toolCategory: activity.phase === "tool" ? activity.toolCategory : undefined, lastActivityAt: now });
      if (!next) return;
      // Coalesce identical activity to at most one persisted heartbeat per second.
      if (next.phase === record.progress.phase && next.toolCategory === record.progress.toolCategory &&
        Date.parse(now) - Date.parse(record.progress.lastActivityAt) < 1000) return;
      this.database.sqlite.prepare("update local_agent_sessions set progress=? where id=?").run(JSON.stringify(next), agentId);
    });
  }

  list(scope: LocalAgentListScope = {}): LocalAgentRecord[] {
    let rows: LocalAgentRow[];

    if (scope.workspaceId && scope.workspaceRoot) {
      // SAFETY: The surrounding checks or construction already match this type.
      rows = unsafeNarrow<LocalAgentRow[]>(this.database.sqlite
        .prepare(
          `select * from local_agent_sessions
           where workspace_id = ? and workspace_root = ?
           order by updated_at desc`,
        )
        .all(scope.workspaceId, resolve(scope.workspaceRoot)));
    } else if (scope.workspaceId) {
      // SAFETY: The surrounding checks or construction already match this type.
      rows = unsafeNarrow<LocalAgentRow[]>(this.database.sqlite
        .prepare(
          `select * from local_agent_sessions
           where workspace_id = ?
           order by updated_at desc`,
        )
        .all(scope.workspaceId));
    } else if (scope.workspaceRoot) {
      // SAFETY: The surrounding checks or construction already match this type.
      rows = unsafeNarrow<LocalAgentRow[]>(this.database.sqlite
        .prepare(
          `select * from local_agent_sessions
           where workspace_root = ?
           order by updated_at desc`,
        )
        .all(resolve(scope.workspaceRoot)));
    } else {
      // SAFETY: The surrounding checks or construction already match this type.
      rows = unsafeNarrow<LocalAgentRow[]>(this.database.sqlite
        .prepare("select * from local_agent_sessions order by updated_at desc")
        .all());
    }

    return rows.map(rowToLocalAgentRecord);
  }

  listResult(scope: LocalAgentListScope = {}): BetterResult<LocalAgentRecord[], AgentStoreError> {
    return storeResult("list", () => this.list(scope));
  }

  create(input: CreateLocalAgentRecordInput): LocalAgentRecord {
    return this.createDispatch(input).record;

  }

  private createDispatch(input: CreateLocalAgentRecordInput): CreatedLocalAgentRecord {
    return transaction(this.database.sqlite, () => {
      const generate = () => `agt_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
      let id = input.id ?? generate();
      validateAgentId(id);
      let existing = this.getRowById(id);

      // Only caller-supplied ids are idempotent; a generated id that collides must never alias another agent.
      if (!input.id) {
        while (existing) {
          id = generate();
          existing = this.getRowById(id);
        }
      }

      if (existing) {
        const record = rowToLocalAgentRecord(existing);
        validateDispatchIdentity(record, input, existing.dispatch_signature);

        return { record, created: false };
      }

      const now = new Date().toISOString();

      const record: LocalAgentRecord = {
        id,
        workspaceId: input.workspaceId,
        workspaceRoot: resolve(input.workspaceRoot),
        profileName: input.profileName,
        providerInstanceId: input.providerInstanceId,
        driver: input.driver,
        model: input.model,
        effort: input.effort,
        writeMode: input.writeMode ?? "allowed",
        status: "starting",
        controlState: "terminal",
        controlRevision: 0,
        createdAt: now,
        updatedAt: now,
      };

      this.database.sqlite
        .prepare(
          `insert into local_agent_sessions (
            id,
            workspace_id,
            workspace_root,
            profile_name,
            provider_instance_id,
            driver,
            model,
            effort,
            write_mode,
            dispatch_signature,
            status,
            created_at,
            updated_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.workspaceId ?? null,
          record.workspaceRoot,
          record.profileName,
          record.providerInstanceId,
          record.driver,
          record.model ?? null,
          record.effort ?? null,
          record.writeMode,
          input.dispatchSignature ?? null,
          record.status,
          record.createdAt,
          record.updatedAt,
        );

      return { record, created: true };
    }, "immediate");
  }

  createResult(input: CreateLocalAgentRecordInput): BetterResult<CreatedLocalAgentRecord, AgentStoreError> {
    return storeResult("create", () => this.createDispatch(input));
  }

  createTaskResult(input: CreateLocalAgentRecordInput, task?: { key: string; hash: string; canonicalRoot: string },
    reuseContext = true, maximumNewSessions = 3):
    BetterResult<{ record: LocalAgentRecord; reused: boolean; resumedContext?: boolean }, AgentStoreError | AgentConflictError> {
    try {
      return Result.ok(transaction(this.database.sqlite, () => {
        if (task) {
          const existing = this.database.sqlite.prepare(`select agent_id, request_hash from agent_task_keys
            where workspace_root = ? and workspace_scope = ? and target = ? and task_key = ?`)
            .get(task.canonicalRoot, input.workspaceId ?? "", input.profileName, task.key) as { agent_id: string; request_hash: string } | undefined;
          if (existing) {
            if (existing.request_hash !== task.hash) throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId: existing.agent_id,
              operation: "task_identity", retryable: false,
              message: `Task key already belongs to ${existing.agent_id}. Use continue for related follow-up work; do not overwrite or replay the original request.` });
            const record = this.getById(existing.agent_id);
            if (!record) throw new Error("Task identity references a missing agent.");
            return { record, reused: true };
          }
        }
        let record: LocalAgentRecord | undefined;
        let resumedContext = false;
        if (reuseContext && input.contextKey && input.workItemId && input.contextSignature) {
          const found = this.database.sqlite.prepare(`select * from local_agent_sessions where workspace_root = ?
            and coalesce(workspace_id, '') = ? and profile_name = ? and work_item_id = ? and context_key = ?
            and context_signature = ? and status in ('starting', 'queued', 'running', 'idle', 'error', 'stopped')
            and not (status = 'error' and coalesce(error, '') like '%PAGINATED_HISTORY_UNSUPPORTED%')
            order by updated_at desc limit 1`)
            .get(resolve(input.workspaceRoot), input.workspaceId ?? "", input.profileName, input.workItemId,
              input.contextKey, input.contextSignature) as LocalAgentRow | undefined;
          if (found) {
            if (["desktop_owned", "reconcile_required"].includes(found.control_state)) throw new AgentConflictError({
              code: "AGENT_CONFLICT", agentId: found.id, operation: "control_owner", retryable: false,
              message: found.control_state === "desktop_owned"
                ? "Codex Desktop owns the related thread; return control before starting related work."
                : "The related thread requires control reconciliation before reuse." });
            if (!["idle", "error", "stopped"].includes(found.status)) throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId: found.id,
              operation: "context_affinity", retryable: true,
              message: "The related session is occupied. Observe it, then continue; do not create another copy of its context." });
            if (found.provider_session_id) {
              // An explicit new task may resume a terminal context even after a
              // provider failure. Keep its identity; never silently fork around
              // quota, history, or reconciliation checks in the normal run path.
              record = this.update(found.id, { status: "starting" });
              resumedContext = true;
            }
          }
        }
        if (!record) {
          if (input.workItemId) {
            const used = (this.database.sqlite.prepare(`select count(*) as n from local_agent_sessions where workspace_root = ?
              and coalesce(workspace_id, '') = ? and work_item_id = ? and (status != 'stopped' or provider_session_id is not null)`)
              .get(resolve(input.workspaceRoot), input.workspaceId ?? "", input.workItemId) as { n: number }).n;
            if (used >= maximumNewSessions) throw new AgentConflictError({ code: "AGENT_CONFLICT", operation: "session_budget", retryable: false,
              message: "New-session budget reached for this work item. Reuse a related session or explicitly adjust the configured budget." });
          }
          const dispatched = this.createDispatch(input);
          if (!dispatched.created) return { record: dispatched.record, reused: true };
          record = dispatched.record;
          this.database.sqlite.prepare(`update local_agent_sessions set context_key = ?, context_signature = ?, work_item_id = ? where id = ?`)
            .run(input.contextKey ?? null, input.contextSignature ?? null, input.workItemId ?? null, record.id);
          record = this.getById(record.id)!;
        }
        if (task) this.database.sqlite.prepare(`insert into agent_task_keys
          (workspace_root, workspace_scope, target, task_key, request_hash, agent_id) values (?, ?, ?, ?, ?, ?)`)
          .run(task.canonicalRoot, input.workspaceId ?? "", input.profileName, task.key, task.hash, record.id);
        return { record, reused: false, resumedContext };
      }, "immediate"));
    } catch (error) {
      return Result.err(AgentConflictError.is(error) ? error : new AgentStoreError("task_identity", error));
    }
  }

  reserveContinueResult(agentId: string, key: string, hash: string): BetterResult<boolean, AgentConflictError | AgentStoreError> {
    try {
      return Result.ok(transaction(this.database.sqlite, () => {
        const old = this.database.sqlite.prepare("select request_hash from agent_continue_keys where agent_id = ? and request_key = ?")
          .get(agentId, key) as { request_hash: string } | undefined;
        if (old) {
          if (old.request_hash !== hash) throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId, operation: "continue_identity",
            retryable: false, message: "Continuation key already belongs to a different request." });
          return true;
        }
        const record = this.getById(agentId);
        if (!record || ["starting", "queued", "running"].includes(record.status)) throw new AgentConflictError({ code: "AGENT_CONFLICT", agentId,
          operation: "continue", retryable: true, message: "This session already has pending work. Observe it before continuing." });
        this.database.sqlite.prepare("insert into agent_continue_keys(agent_id, request_key, request_hash) values (?, ?, ?)").run(agentId, key, hash);
        this.update(agentId, { status: "starting" });
        return false;
      }, "immediate"));
    } catch (error) { return Result.err(AgentConflictError.is(error) ? error : new AgentStoreError("continue_identity", error)); }
  }

  getById(id: string): LocalAgentRecord | undefined {
    const exact = this.getRowById(id);

    return exact ? rowToLocalAgentRecord(exact) : undefined;
  }

  private getRowById(id: string): LocalAgentRow | undefined {
    // SAFETY: The surrounding checks or construction already match this type.
    return this.database.sqlite
      .prepare(
        `select * from local_agent_sessions
         where id = ?
         limit 1`,
      )
      .get(id) as LocalAgentRow | undefined;
  }

  getByIdResult(id: string): BetterResult<LocalAgentRecord | undefined, AgentStoreError> {
    return storeResult("get", () => this.getById(id));
  }

  /**
   * Compatibility alias for callers that already use the store directly.
   * Identity lookup is exact and never falls back to provider session IDs.
   */
  get(id: string): LocalAgentRecord | undefined {
    return this.getById(id);
  }

  update(id: string, patch: Partial<Omit<LocalAgentRecord, "id" | "createdAt">>): LocalAgentRecord {
    const current = this.getById(id);

    if (!current) throw new Error(`Unknown subagent id: ${id}`);

    const updated: LocalAgentRecord = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    if (patch.status && (patch.status !== current.status || patch.status === "starting" || !current.progress)) {
      const reset = patch.status === "starting" || !current.progress || ["idle", "error", "stopped"].includes(current.status);
      const startedAt = reset ? updated.updatedAt : current.progress!.startedAt;
      updated.progress = { startedAt, lastActivityAt: updated.updatedAt,
        admittedAt: patch.status === "running" ? (reset ? updated.updatedAt : current.progress?.admittedAt ?? updated.updatedAt)
          : reset ? undefined : current.progress?.admittedAt,
        phase: patch.status === "queued" ? "queued" : patch.status === "starting" ? "preparing"
          : patch.status === "running" ? "provider" : "finished" };
    }

    this.database.sqlite
      .prepare(
        `update local_agent_sessions set
          workspace_id = ?,
          workspace_root = ?,
          worktree_path = ?,
          branch = ?,
          profile_name = ?,
          provider_instance_id = ?,
          driver = ?,
          model = ?,
          effort = ?,
          write_mode = ?,
          provider_session_id = ?,
          status = ?,
          latest_response = ?,
          error = ?,
          error_code = ?,
          error_retryable = ?,
          context_key = ?,
          context_signature = ?,
          work_item_id = ?,
          recovery_type = ?,
          parent_provider_session_id = ?,
          control_state = ?,
          provider_turn_id = ?,
          control_revision = ?,
          error_detail = ?,
          latest_turn_id = ?,
          updated_at = ?,
          progress = ?
         where id = ?`,
      )
      .run(
        updated.workspaceId ?? null,
        resolve(updated.workspaceRoot),
        updated.worktreePath ?? null,
        updated.branch ?? null,
        updated.profileName,
        updated.providerInstanceId,
        updated.driver,
        updated.model ?? null,
        updated.effort ?? null,
        updated.writeMode,
        updated.providerSessionId ?? null,
        updated.status,
        updated.latestResponse ?? null,
        updated.error ?? null,
        updated.errorCode ?? null,
        updated.errorRetryable === undefined ? null : String(updated.errorRetryable),
        updated.contextKey ?? null,
        updated.contextSignature ?? null,
        updated.workItemId ?? null,
        updated.recoveryType ?? null,
        updated.parentProviderSessionId ?? null,
        updated.controlState,
        updated.providerTurnId ?? null,
        updated.controlRevision,
        updated.errorDetail ?? null,
        updated.latestTurnId ?? null,
        updated.updatedAt,
        updated.progress ? JSON.stringify(decodeAgentProgress(updated.progress)) : null,
        updated.id,
      );

    return updated;
  }

  /** Drops a record that never ran, so its caller-supplied id can be reused. */
  delete(id: string): void {
    this.database.sqlite.prepare("delete from local_agent_sessions where id = ?").run(id);
  }

  deleteResult(id: string): BetterResult<void, AgentStoreError> {
    return storeResult("delete", () => this.delete(id));
  }

  updateResult(
    id: string,
    patch: Partial<Omit<LocalAgentRecord, "id" | "createdAt">>,
  ): BetterResult<LocalAgentRecord, AgentStoreError> {
    return storeResult("update", () => this.update(id, patch));
  }

  beginTurn(agentId: string, input: BeginLocalAgentTurnInput): BegunLocalAgentTurn {
    return transaction(this.database.sqlite, () => {
      const current = this.getById(agentId);

      if (!current) throw new Error(`Unknown subagent id: ${agentId}`);

      if (current.status === "running") {
        throw new Error(`Subagent ${agentId} already has a running turn.`);
      }

      const agent = this.update(agentId, {
        status: "running",
        model: input.model,
        effort: input.effort,
        writeMode: input.writeMode ?? current.writeMode,
        error: undefined,
        errorCode: undefined,
        errorRetryable: undefined,
        errorDetail: undefined,
        latestTurnId: input.turnId,
      });

      const result = this.database.sqlite
        .prepare(
          `insert into local_agent_turns (
            turn_id,
            agent_id,
            prompt,
            status,
            created_at
          ) values (?, ?, ?, 'running', ?)`,
        )
        .run(input.turnId, agentId, input.prompt, agent.updatedAt);

      this.database.sqlite
        .prepare(
          `delete from local_agent_turn_events
           where turn_row_id in (
             select id from local_agent_turns where agent_id = ?
             order by id desc limit -1 offset ?
           )`,
        )
        .run(agentId, TURNS_WITH_EVENTS_PER_AGENT);
      const turn = this.getTurnById(Number(result.lastInsertRowid));

      if (!turn) throw new Error(`Unable to load the new turn for subagent ${agentId}.`);

      return { agent, turn };
    }, "immediate");
  }

  beginTurnResult(
    agentId: string,
    input: BeginLocalAgentTurnInput,
  ): BetterResult<BegunLocalAgentTurn, AgentStoreError> {
    return storeResult("begin_turn", () => this.beginTurn(agentId, input));
  }

  finishTurn(
    agentId: string,
    turnId: number,
    completion: FinishLocalAgentTurnInput,
  ): LocalAgentRecord {
    return transaction(this.database.sqlite, () => {
      const turn = this.getTurnById(turnId);

      if (!turn || turn.agentId !== agentId) {
        throw new Error(`Unknown turn ${turnId} for subagent ${agentId}.`);
      }

      if (turn.status !== "running") {
        throw new Error(`Turn ${turnId} for subagent ${agentId} is already ${turn.status}.`);
      }

      const currentAgent = this.getById(agentId);

      if (!currentAgent) throw new Error(`Unknown subagent id: ${agentId}`);

      const completedAt = new Date().toISOString();
      this.database.sqlite
        .prepare(
          `update local_agent_turns set
            status = ?,
            response = ?,
            error = ?,
            error_code = ?,
            error_retryable = ?,
            error_detail = ?,
            completed_at = ?
           where id = ? and agent_id = ?`,
        )
        .run(
          completion.status,
          completion.status === "completed" ? completion.response ?? null : null,
          completion.status === "completed" ? null : completion.error ?? null,
          completion.status === "completed" ? null : completion.errorCode ?? null,
          completion.status === "completed" || completion.errorRetryable === undefined
            ? null
            : String(completion.errorRetryable),
          completion.status === "completed" ? null : completion.errorDetail ?? null,
          completedAt,
          turnId,
          agentId,
        );

       if (completion.status === "completed") {
         return this.update(agentId, {
          providerSessionId: completion.providerSessionId ?? currentAgent.providerSessionId,
          contextSignature: completion.contextSignature ?? currentAgent.contextSignature,
          status: "idle",
          latestResponse: completion.response,
          error: undefined,
          errorCode: undefined,
          errorRetryable: undefined,
          errorDetail: undefined,
        });
      }

      return this.update(agentId, {
        status: completion.status === "failed" ? "error" : "stopped",
        error: completion.error,
        errorCode: completion.errorCode,
        errorRetryable: completion.errorRetryable,
        errorDetail: completion.errorDetail,
      });
    }, "immediate");
  }

  finishTurnResult(
    agentId: string,
    turnId: number,
    completion: FinishLocalAgentTurnInput,
  ): BetterResult<LocalAgentRecord, AgentStoreError> {
    return storeResult("finish_turn", () => this.finishTurn(agentId, turnId, completion));
  }

  getTurnById(turnId: number): LocalAgentTurnRecord | undefined {
    // SAFETY: The surrounding checks or construction already match this type.
    const row = this.database.sqlite
      .prepare("select * from local_agent_turns where id = ? limit 1")
      .get(turnId) as LocalAgentTurnRow | undefined;

    return row ? rowToLocalAgentTurnRecord(row) : undefined;
  }

  getTurnByIdResult(
    turnId: number,
  ): BetterResult<LocalAgentTurnRecord | undefined, AgentStoreError> {
    return storeResult("get_turn", () => this.getTurnById(turnId));
  }

  getTurnByTurnId(turnId: string): LocalAgentTurnRecord | undefined {
    // SAFETY: The surrounding checks or construction already match this type.
    const row = this.database.sqlite
      .prepare("select * from local_agent_turns where turn_id = ? limit 1")
      .get(turnId) as LocalAgentTurnRow | undefined;

    return row ? rowToLocalAgentTurnRecord(row) : undefined;
  }

  getTurnByTurnIdResult(
    turnId: string,
  ): BetterResult<LocalAgentTurnRecord | undefined, AgentStoreError> {
    return storeResult("get_turn", () => this.getTurnByTurnId(turnId));
  }

  appendTurnEvent(turn: LocalAgentTurnRecord, seq: number, event: LocalAgentTurnEventBody, at: string): void {
    this.database.sqlite
      .prepare(
        `insert into local_agent_turn_events (turn_row_id, seq, type, data, created_at)
         values (?, ?, ?, ?, ?)`,
      )
      .run(turn.id, seq, event.type, JSON.stringify(event), at);
  }

  appendTurnEventResult(
    turn: LocalAgentTurnRecord,
    seq: number,
    event: LocalAgentTurnEventBody,
    at: string,
  ): BetterResult<void, AgentStoreError> {
    return storeResult("append_turn_event", () => this.appendTurnEvent(turn, seq, event, at));
  }

  listTurnEvents(turn: LocalAgentTurnRecord, afterSeq = 0): LocalAgentTurnEvent[] {
    // SAFETY: The surrounding checks or construction already match this type.
    const rows = unsafeNarrow<LocalAgentTurnEventRow[]>(this.database.sqlite
      .prepare(
        `select seq, type, data, created_at from local_agent_turn_events
         where turn_row_id = ? and seq > ?
         order by seq asc`,
      )
      .all(turn.id, afterSeq));

    return rows.map((row) => ({
      // SAFETY: The surrounding checks or construction already match this type.
      ...(JSON.parse(row.data) as LocalAgentTurnEventBody),
      turnId: turn.turnId,
      seq: row.seq,
      at: row.created_at,
    }));
  }

  listTurnEventsResult(
    turn: LocalAgentTurnRecord,
    afterSeq?: number,
  ): BetterResult<LocalAgentTurnEvent[], AgentStoreError> {
    return storeResult("list_turn_events", () => this.listTurnEvents(turn, afterSeq));
  }

  getLatestTurn(agentId: string): LocalAgentTurnRecord | undefined {
    // SAFETY: The surrounding checks or construction already match this type.
    const row = this.database.sqlite
      .prepare("select * from local_agent_turns where agent_id = ? order by id desc limit 1")
      .get(agentId) as LocalAgentTurnRow | undefined;

    return row ? rowToLocalAgentTurnRecord(row) : undefined;
  }

  getLatestTurnResult(
    agentId: string,
  ): BetterResult<LocalAgentTurnRecord | undefined, AgentStoreError> {
    return storeResult("get_latest_turn", () => this.getLatestTurn(agentId));
  }

  listTurns(agentId: string): LocalAgentTurnRecord[] {
    // SAFETY: The surrounding checks or construction already match this type.
    const rows = unsafeNarrow<LocalAgentTurnRow[]>(this.database.sqlite
      .prepare("select * from local_agent_turns where agent_id = ? order by id asc")
      .all(agentId));

    return rows.map(rowToLocalAgentTurnRecord);
  }

  reconcileActiveRuns(message = "DevSpace restarted while this agent turn was running."): number {
    return transaction(this.database.sqlite, () => {
      const now = new Date().toISOString();
      this.database.sqlite.prepare(`update local_agent_sessions
        set control_state='reconcile_required', control_revision=control_revision+1, updated_at=?
        where control_state in ('devspace_active','interrupting','desktop_pending')`).run(now);
      this.database.sqlite
        .prepare(
          `update local_agent_turns
           set status = 'failed', error = ?, error_code = 'DAEMON_UNAVAILABLE',
               error_retryable = 'true', completed_at = ?
           where status = 'running'`,
        )
        .run(message, now);

      const result = this.database.sqlite
        .prepare(
          `update local_agent_sessions
           set status = 'error', error = ?, error_code = 'DAEMON_UNAVAILABLE', error_retryable = 'true', updated_at = ?
            where status in ('starting', 'queued', 'running')`,
        )
        .run(message, now);

      return Number(result.changes);
    }, "immediate");
  }

  reconcileActiveRunsResult(
    message = "DevSpace restarted while this agent turn was running.",
  ): BetterResult<number, AgentStoreError> {
    return storeResult("reconcile_active_runs", () => this.reconcileActiveRuns(message));
  }

  close(): void {
    this.database.close();
  }

}

export function createLocalAgentStore(stateDir: string): LocalAgentStore {
  return new LocalAgentStore(stateDir);
}

function rowToLocalAgentRecord(row: LocalAgentRow): LocalAgentRecord {
  return {
    progress: row.progress ? decodeAgentProgress(JSON.parse(row.progress)) : undefined,
    id: row.id,
    workspaceId: row.workspace_id ?? undefined,
    workspaceRoot: row.workspace_root,
    worktreePath: row.worktree_path ?? undefined,
    branch: row.branch ?? undefined,
    profileName: row.profile_name,
    providerInstanceId: row.provider_instance_id,
    driver: row.driver,
    model: row.model ?? undefined,
    effort: row.effort ?? undefined,
    writeMode: readWriteMode(row.write_mode),
    providerSessionId: row.provider_session_id ?? undefined,
    status: readStatus(row.status),
    latestResponse: row.latest_response ?? undefined,
    error: row.error ?? undefined,
    errorCode: row.error_code ?? undefined,
    errorRetryable: readOptionalBoolean(row.error_retryable),
    errorDetail: row.error_detail ?? undefined,
    latestTurnId: row.latest_turn_id ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    contextKey: row.context_key ?? undefined,
    contextSignature: row.context_signature ?? undefined,
    workItemId: row.work_item_id ?? undefined,
    recoveryType: row.recovery_type === "fresh_thread_handoff" ? row.recovery_type : undefined,
    parentProviderSessionId: row.parent_provider_session_id ?? undefined,
    controlState: readControlState(row.control_state),
    providerTurnId: row.provider_turn_id ?? undefined,
    controlRevision: row.control_revision,
  };
}

function readControlState(value: string): AgentControlState {
  if (["devspace_active", "interrupting", "desktop_pending", "desktop_owned", "reconcile_required", "terminal"].includes(value)) {
    return value as AgentControlState;
  }
  return "reconcile_required";
}

function rowToLocalAgentTurnRecord(row: LocalAgentTurnRow): LocalAgentTurnRecord {
  return {
    id: row.id,
    turnId: row.turn_id,
    agentId: row.agent_id,
    prompt: row.prompt,
    status: readTurnStatus(row.status),
    response: row.response ?? undefined,
    error: row.error ?? undefined,
    errorCode: row.error_code ?? undefined,
    errorRetryable: readOptionalBoolean(row.error_retryable),
    errorDetail: row.error_detail ?? undefined,
    createdAt: row.created_at,
    completedAt: row.completed_at ?? undefined,
  };
}

function readTurnStatus(status: string): LocalAgentTurnStatus {
  if (status === "running" || status === "completed" || status === "failed" || status === "stopped") {
    return status;
  }

  throw new Error(`Invalid stored local agent turn status: ${status}`);
}

function readOptionalBoolean(value: string | null): boolean | undefined {
  if (value === "true") return true;

  if (value === "false") return false;

  return undefined;
}

function storeResult<T>(operation: string, run: () => T): BetterResult<T, AgentStoreError> {
  try {
    return Result.ok(run());
  } catch (cause) {
    if (isProgrammerDefect(cause)) throw cause;

    return Result.err(new AgentStoreError(operation, cause));
  }
}

function readStatus(status: string): LocalAgentStatus {
  if (
    status === "starting" ||
    status === "queued" ||
    status === "running" ||
    status === "idle" ||
    status === "error" ||
    status === "stopped"
  ) {
    return status;
  }

  return "error";
}

function readWriteMode(value: string): LocalAgentWriteMode {
  if (value === "read_only" || value === "allowed" || value === "full_access") return value;
  throw new Error(`Invalid stored local agent write mode: ${value}`);
}

function validateDispatchIdentity(
  existing: LocalAgentRecord,
  input: CreateLocalAgentRecordInput,
  storedSignature: string | null,
): void {
  const expected = {
    workspaceId: input.workspaceId,
    workspaceRoot: resolve(input.workspaceRoot),
    profileName: input.profileName,
    providerInstanceId: input.providerInstanceId,
    driver: input.driver,
  };

  // SAFETY: The surrounding checks or construction already match this type.
  for (const key of Object.keys(expected) as Array<keyof typeof expected>) {
    if (existing[key] !== expected[key]) {
      throw new LocalAgentDispatchConflictError(
        `Subagent id ${existing.id} is already owned by a different dispatch.`,
      );
    }
  }

  if (storedSignature !== (input.dispatchSignature ?? null)) {
    throw new LocalAgentDispatchConflictError(
      `Subagent id ${existing.id} is already owned by a different dispatch.`,
    );
  }

  if (storedSignature !== null) return;

  if (
    existing.model !== input.model
    || existing.effort !== input.effort
    || existing.writeMode !== (input.writeMode ?? "allowed")
  ) {
    throw new LocalAgentDispatchConflictError(
      `Subagent id ${existing.id} is already owned by a different dispatch.`,
    );
  }
}
