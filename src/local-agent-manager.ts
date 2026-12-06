import { isObjectValue, optionalFields, jsonKind } from "./json-value.js";
import type { JsonObject, WireInput } from "./json-value.js";
import { resolve } from "node:path";
import { ExecutionCoordinator, ExecutionConflictError, canonicalExecutionRoot, type ExecutionClaim, type ExecutionTicket } from "./execution-coordinator.js";
import { setTimeout as delay } from "node:timers/promises";
import { contextPrompt, validateContextShape, verifyHostContext, type HostPreparedContext } from "./workspace-context.js";
import { createHash, randomUUID } from "node:crypto";
import { WorkLedger } from "./work-ledger.js";
import { limitedReasoningEffort } from "./agent-reasoning-limit.js";
import { Result, type Result as BetterResult } from "better-result";
import {
  AgentConflictError,
  AgentProviderCancelledError,
  AgentProviderUnavailableError,
  AgentScopeError,
  AgentStoreError,
  AgentTargetError,
  isLocalAgentError,
  isProgrammerDefect,
  type LocalAgentError,
} from "./local-agent-errors.js";
import {
  createLocalAgentTurnId,
  MAX_TURN_EVENT_BYTES,
  MAX_TURN_EVENTS,
  providerErrorDetail,
  sanitizeActivityEvent,
  type LocalAgentTurnEvent,
  type LocalAgentTurnEventBody,
} from "./local-agent-events.js";
import {
  type LocalAgentProfile,
} from "./local-agent-profiles.js";
import { localAgentCancelledError } from "./local-agent-cancellation.js";
import type { LocalAgentProviderAvailability } from "./local-agent-availability.js";
import type { LocalAgentDriverKind } from "./local-agent-provider.js";
import {
  resolveLocalAgentTarget,
} from "./local-agent-targets.js";
import {
  LocalAgentDispatchConflictError,
  type LocalAgentRecord,
  type LocalAgentStore,
  type LocalAgentTurnRecord,
  type LocalAgentTurnStatus,
  type LocalAgentWorkspaceScope,
} from "./local-agent-store.js";
import {
  type LocalAgentDriver,
  type LocalAgentRunCallbacks,
  type LocalAgentRunInput,
  type LocalAgentRuntimeContext,
  type LocalAgentTurnControl,
  type LocalAgentWriteMode,
} from "./local-agent-runtime.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { assertAllowedPath } from "./roots.js";
import { createAgentWorktree, missingWorktreeError, type AgentWorktree } from "./local-agent-worktree.js";
import {
  isSubagentProviderEnabled,
  subagentProviderConfig,
  type SubagentsConfig,
} from "./local-agent-config.js";

export interface StartLocalAgentInput {
  agentId?: string;
  target: string;
  prompt: string;
  workspaceRoot: string;
  workspaceId?: string;
  model?: string;
  effort?: string;
  writeMode?: LocalAgentWriteMode;
  taskKey?: string;
  workItemId?: string;
  contextKey?: string;
  freshContext?: boolean;
  context?: HostPreparedContext;
  resources?: string[];
  workRunId?: string;
  /** Run in a new git worktree of `workspaceRoot` instead of in `workspaceRoot` itself. */
  worktree?: { branch?: string };
}

export interface RunOverrides {
  model?: string;
  effort?: string;
  writeMode?: LocalAgentWriteMode;
  requestKey?: string;
  context?: HostPreparedContext;
  resources?: string[];
  workRunId?: string;
}

export interface LocalAgentManagerLogger {
  (level: "info" | "warn" | "error", event: string, fields: JsonObject): void;
}

// Kept below the client's default request deadline so a slow stop is reported as a conflict, not a daemon timeout.
const DEFAULT_STOP_TIMEOUT_MS = 20_000;

export interface LocalAgentManagerOptions {
  store: LocalAgentStore;
  drivers: readonly LocalAgentDriver[];
  pool: LocalAgentRuntimePool;
  loadProfiles: (workspaceRoot: string) => Promise<LocalAgentProfile[]>;
  agentDir?: string;
  allowedRoots?: readonly string[];
  managedWorkspaceSource?: (workspaceRoot: string, workspaceId: string) => string | undefined;
  /** Where `worktree` starts create their checkouts. Without it they are refused. */
  worktreeRoot?: string;
  logger?: LocalAgentManagerLogger;
  subagents: SubagentsConfig;
  stopTimeoutMs?: number;
  /** Preflight for a provider's executable, so a missing one fails the request instead of the turn. */
  providerAvailability?: (providerInstanceId: string) => LocalAgentProviderAvailability;
}

export type AgentStartError =
  | AgentTargetError
  | AgentScopeError
  | AgentConflictError
  | AgentStoreError
  | AgentProviderUnavailableError;

export type AgentContinueError = AgentStartError;

export type AgentLookupError = AgentTargetError | AgentScopeError | AgentStoreError;

export type AgentListError = AgentScopeError | AgentStoreError;

export type AgentWaitError = AgentLookupError;
export type AgentControlAction = "steer" | "interrupt" | "takeover" | "returnControl";
export interface LocalAgentControlInput {
  agentId: string;
  action: AgentControlAction;
  workRunId: string;
  requestKey: string;
  expectedTurnId?: string;
  prompt?: string;
  scope: LocalAgentWorkspaceScope;
}
export interface LocalAgentControlReceipt {
  agentId: string;
  action: AgentControlAction;
  accepted: true;
  providerThreadId: string;
  providerTurnId?: string;
  controlState: LocalAgentRecord["controlState"];
  controlRevision: number;
}

export type AgentStopError = AgentLookupError | AgentConflictError;

export type AgentEventsError = AgentLookupError;

export interface LocalAgentFailure {
  code: string;
  message: string;
  retryable: boolean;
  detail?: string;
}

export type LocalAgentWaitResult = { turnId?: string; worktree?: string; branch?: string } & (
  | { id: string; status: "running"; wait?: "timeout" }
  | { id: string; status: "completed"; response?: string }
  | { id: string; status: "failed"; error: LocalAgentFailure }
  | { id: string; status: "stopped"; error?: LocalAgentFailure }
);

export interface LocalAgentTurnEventsQuery {
  /** Defaults to the agent's latest turn. */
  turnId?: string;
  afterSeq?: number;
}

export interface LocalAgentTurnEvents {
  agentId: string;
  turnId: string;
  status: LocalAgentTurnStatus;
  events: LocalAgentTurnEvent[];
}

interface ActiveLocalAgentTurn {
  turnRowId: number;
  completion: Promise<void>;
  workRunId: string;
  control?: LocalAgentTurnControl;
  abortController: AbortController;
}

/**
 * Owns one durable DevSpace agent's turn lifecycle. Provider runtimes remain
 * below this seam; this class only translates records into provider inputs and
 * persists the result.
 */
export class LocalAgentManager {
  private readonly store: LocalAgentStore;
  private readonly drivers = new Map<string, LocalAgentDriver>();
  private readonly pool: LocalAgentRuntimePool;
  private readonly loadProfiles: (workspaceRoot: string) => Promise<LocalAgentProfile[]>;
  private readonly agentDir?: string;
  private readonly allowedRoots?: readonly string[];
  private readonly managedWorkspaceSource?: (workspaceRoot: string, workspaceId: string) => string | undefined;
  private readonly worktreeRoot?: string;
  private readonly logger?: LocalAgentManagerLogger;
  private readonly subagents: SubagentsConfig;
  private readonly stopTimeoutMs: number;
  private readonly providerAvailability?: (providerInstanceId: string) => LocalAgentProviderAvailability;
  private readonly activeTurns = new Map<string, ActiveLocalAgentTurn>();
  private readonly queuedTurns = new Map<string, AbortController>();
  private readonly execution: ExecutionCoordinator;
  private readonly ledger: WorkLedger;
  private accepting = true;
  private closePromise?: Promise<void>;

  constructor(options: LocalAgentManagerOptions) {
    this.store = options.store;
    this.execution = new ExecutionCoordinator(options.store.stateDir);
    this.ledger = new WorkLedger(options.store.stateDir);

    for (const driver of options.drivers) this.drivers.set(driver.providerInstanceId, driver);
    this.pool = options.pool;
    this.loadProfiles = options.loadProfiles;
    this.agentDir = options.agentDir;
    this.allowedRoots = options.allowedRoots;
    this.managedWorkspaceSource = options.managedWorkspaceSource;
    this.worktreeRoot = options.worktreeRoot;
    this.logger = options.logger;
    this.subagents = options.subagents;
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    this.providerAvailability = options.providerAvailability;
  }

  reconcileActiveRuns(message?: string): BetterResult<number, AgentStoreError> {
    try { this.ledger.reconcileInterruptedExecutions(); }
    catch (error) { return Result.err(new AgentStoreError("reconcile_work_ledger", error)); }
    return this.store.reconcileActiveRunsResult(message);
  }

  async start(input: StartLocalAgentInput): Promise<BetterResult<LocalAgentRecord, AgentStartError>> {
    return Result.gen(async function* (this: LocalAgentManager) {
      yield* this.acceptingResult("start");

      const workspaceRoot = yield* this.authorizeWorkspace(
        input.workspaceRoot,
        input.workspaceId,
        "start",
      );

      const profiles = yield* Result.await(this.loadProfilesResult(workspaceRoot, input.target));

      const target = resolveLocalAgentTarget(
        input.target,
        profiles,
        input.model,
        input.effort,
        this.subagents.providers,
      );

      if (!target) {
        return Result.err(new AgentTargetError({
          code: "UNKNOWN_TARGET",
          target: input.target,
          retryable: false,
          message: `Unknown subagent profile or provider: ${input.target}.${
            this.subagents.enabled ? "" : " Subagents are disabled by subagents.enabled in config."
          }`,
        }));
      }

      if (target.kind === "profile" && target.profile.disabled) {
        return Result.err(new AgentTargetError({
          code: "PROVIDER_DISABLED",
          target: target.name,
          provider: target.provider,
          retryable: false,
          message: `Subagent profile is disabled: ${target.name}.`,
        }));
      }
      yield* this.providerEnabledResult(target.provider, target.name, "start");
      const driver = yield* this.driverResult(target.provider, "start");
      yield* this.providerAvailableResult(target.provider, driver, "start");
      try {
        validateContextShape(input.context);
        for (const key of [input.workItemId, input.contextKey]) {
          if (key !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(key)) throw new Error("Invalid context/work item key.");
        }
        if (input.contextKey && !input.workItemId) throw new Error("Context affinity requires a workItemId.");
      } catch (error) {
        return Result.err(new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: input.target,
          retryable: false, message: error instanceof Error ? error.message : "Invalid host context." }));
      }
      if (input.taskKey !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.taskKey)) {
        return Result.err(new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: input.target,
          retryable: false, message: "Invalid task key." }));
      }
      const task = input.taskKey ? { key: input.taskKey, canonicalRoot: canonicalExecutionRoot(workspaceRoot),
        hash: createHash("sha256").update(JSON.stringify([input.prompt, input.target, input.writeMode, input.model, input.effort,
          input.context, input.contextKey, input.workItemId, input.freshContext, input.resources, input.workRunId])).digest("hex") } : undefined;
      const provider = this.subagents.providers.find((entry) => entry.id === target.provider);
      const mode = input.writeMode ?? provider?.writeMode ?? "allowed";
      const readDefaults = mode === "read_only" ? provider?.readOnlyDefaults : undefined;
      let effectiveEffort: string | undefined;
      try { effectiveEffort = limitedReasoningEffort(provider, input.model ?? readDefaults?.model ?? target.model,
        input.effort ?? readDefaults?.effort ?? target.effort); }
      catch (error) { return Result.err(new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: input.target,
        retryable: false, message: error instanceof Error ? error.message : "Reasoning policy rejected the request." })); }
      const signature = createHash("sha256").update(JSON.stringify([target.provider,
        input.model ?? readDefaults?.model ?? target.model, effectiveEffort,
        mode, target.kind === "profile" ? target.profile.body : "", "host-first-v1"])).digest("hex");
      const createdResult = this.store.createTaskResult({
        id: input.agentId,
        workspaceId: input.workspaceId,
        workspaceRoot,
        profileName: target.name,
        providerInstanceId: target.provider,
        driver: driver.provider,
        model: target.model,
        effort: target.effort,
        writeMode: mode,
        dispatchSignature: dispatchSignature(input, workspaceRoot, target.model, target.effort),
        contextKey: input.contextKey,
        contextSignature: signature,
        workItemId: input.workItemId,
      }, task, !input.freshContext, this.subagents.maxNewSessionsPerWorkItem ?? 3);
      if (createdResult.isErr() && createdResult.error instanceof AgentStoreError && createdResult.error.cause instanceof LocalAgentDispatchConflictError) {
        return Result.err(dispatchConflict(input.agentId ?? "unknown"));
      }
      const created = yield* createdResult;
      let record = created.record;
      if (created.reused) {
        yield* this.agentWorkspaceResult(record, { workspaceId: input.workspaceId, workspaceRoot }, "start");
        return Result.ok(record);
      }
      if (input.worktree) {
        // Created only for a new record, so a retried request id never makes a second worktree.
        const worktree = await this.createWorktree(record, workspaceRoot, input.worktree.branch);

        if (worktree.isErr()) {
          this.store.deleteResult(record.id);

          return Result.err(worktree.error);
        }

        const updated = yield* this.store.updateResult(record.id, {
          worktreePath: worktree.value.path,
          branch: worktree.value.branch,
        });

        record = updated;
      }

      const started = this.begin(record, input.prompt, {
        model: input.model,
        effort: input.effort,
        writeMode: input.writeMode,
        context: input.context,
        resources: input.resources,
        workRunId: input.workRunId,
      }, input.workspaceId, target);
      if (started.isErr()) this.store.updateResult(record.id, {
        status: "stopped", error: started.error.message,
        errorCode: started.error.code, errorRetryable: started.error.retryable,
      });
      return started;
    }.bind(this));
  }

  private async createWorktree(
    record: LocalAgentRecord,
    workspaceRoot: string,
    branch: string | undefined,
  ): Promise<BetterResult<AgentWorktree, AgentScopeError>> {
    if (!this.worktreeRoot) {
      return Result.err(new AgentScopeError({
        code: "WORKTREE_CREATE_FAILED",
        agentId: record.id,
        operation: "start",
        retryable: false,
        message: "Worktrees are not configured: no worktree root.",
      }));
    }

    return createAgentWorktree({ agentId: record.id, workspaceRoot, worktreeRoot: this.worktreeRoot, branch });
  }

  async continue(
    agentId: string,
    prompt: string,
    overrides: RunOverrides = {},
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<LocalAgentRecord, AgentContinueError>> {
    return Result.gen(async function* (this: LocalAgentManager) {
      yield* this.acceptingResult("continue", agentId);
      const record = yield* this.store.getByIdResult(agentId);

      if (!record) return Result.err(agentNotFound(agentId));
      yield* this.agentWorkspaceResult(record, scope, "continue");
      const missingWorktree = missingWorktreeError(record, "continue");

      if (missingWorktree) return Result.err(missingWorktree);
      yield* this.writeModeResult(record, overrides.writeMode);
      if (record.controlState === "desktop_owned" || record.controlState === "reconcile_required") {
        return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT", agentId: record.id, operation: "control_owner",
          retryable: false, message: record.controlState === "desktop_owned"
            ? "Codex Desktop owns this thread. Return control from the local project console before continuing."
            : "Thread control requires reconciliation before another provider request." }));
      }
      const profiles = yield* Result.await(this.loadProfilesResult(record.workspaceRoot, record.profileName));
      yield* this.profileForRecordResult(record, profiles);
      yield* this.providerEnabledResult(record.providerInstanceId, record.profileName, "continue");
      const driver = yield* this.driverResult(record.providerInstanceId, "continue", agentId, record.driver);
      yield* this.providerAvailableResult(record.providerInstanceId, driver, "continue", agentId);
      const target = resolveLocalAgentTarget(
        record.profileName, profiles, undefined, undefined, this.subagents.providers,
      );
      try { validateContextShape(overrides.context); } catch {
        return Result.err(new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: record.profileName,
          retryable: false, message: "Invalid host-prepared continuation context." }));
      }
      {
        // Even a legacy CLI continuation needs a cross-process reservation.
        // Without a caller key it is not replayable, but it still cannot race a thread.
        const key = overrides.requestKey ?? `legacy-${randomUUID()}`;
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(key)) return Result.err(new AgentTargetError({
          code: "TARGET_RESOLUTION_FAILED", target: record.profileName, retryable: false, message: "Invalid continuation request key." }));
        const hash = createHash("sha256").update(JSON.stringify([prompt, overrides])).digest("hex");
        const replay = yield* this.store.reserveContinueResult(agentId, key, hash);
        if (replay) return this.store.getByIdResult(agentId).map((value) => value!);
      }
      const begun = this.begin(record, prompt, overrides, scope.workspaceId, target);
      return begun;
    }.bind(this));
  }

  get(
    agentId: string,
    scope: LocalAgentWorkspaceScope,
  ): BetterResult<LocalAgentRecord, AgentLookupError> {
    const lookup = this.store.getByIdResult(agentId);

    if (lookup.isErr()) return lookup;
    const record = lookup.value;

    if (!record) return Result.err(agentNotFound(agentId));
    const scoped = this.agentWorkspaceResult(record, scope, "get");

    if (scoped.isErr()) return scoped;

    return Result.ok(record);
  }

  list(scope: LocalAgentWorkspaceScope): BetterResult<LocalAgentRecord[], AgentListError> {
    return this.authorizeWorkspace(scope.workspaceRoot, scope.workspaceId, "list").andThen((workspaceRoot) => (
      this.store.listResult({
        workspaceId: scope.workspaceId,
        workspaceRoot,
      })
    ));
  }

  getTurn(
    agentId: string,
    scope: LocalAgentWorkspaceScope,
  ): BetterResult<LocalAgentTurnRecord | undefined, AgentLookupError> {
    const agent = this.get(agentId, scope);

    if (agent.isErr()) return agent;

    return this.store.getLatestTurnResult(agentId);
  }

  async wait(
    agentIds: readonly string[],
    scope: LocalAgentWorkspaceScope,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<BetterResult<LocalAgentWaitResult[], AgentWaitError>> {
    const captures: Array<{ agent: LocalAgentRecord; turn?: LocalAgentTurnRecord }> = [];

    for (const agentId of unique(agentIds)) {
      const agent = this.get(agentId, scope);

      if (agent.isErr()) return agent;
      const turn = this.store.getLatestTurnResult(agentId);

      if (turn.isErr()) return turn;
      captures.push({ agent: agent.value, turn: turn.value });
    }

    const pending: Promise<void>[] = [];

    for (const capture of captures) {
      if (capture.turn?.status !== "running") continue;
      const active = this.activeTurns.get(capture.agent.id);

      if (active?.turnRowId !== capture.turn.id) {
        return Result.err(new AgentStoreError(
          "wait",
          new Error(`Turn ${capture.turn.id} is not active.`),
          `Running turn state is unavailable for subagent ${capture.agent.id}.`,
        ));
      }

      pending.push(active.completion);
    }

    const timedOut = pending.length > 0
      ? await waitForTurns(pending, timeoutMs, signal)
      : false;

    const results: LocalAgentWaitResult[] = [];

    for (const capture of captures) {
      const worktree = capture.agent.worktreePath
        ? { worktree: capture.agent.worktreePath, branch: capture.agent.branch }
        : {};

      if (!capture.turn) {
        results.push({ ...waitResultFromAgent(capture.agent, timedOut), ...worktree });
        continue;
      }

      const turn = this.store.getTurnByIdResult(capture.turn.id);

      if (turn.isErr()) return turn;
      results.push({
        ...(turn.value
          ? waitResultFromTurn(turn.value, timedOut)
          : waitResultFromAgent(capture.agent, timedOut)),
        ...worktree,
      });
    }

    return Result.ok(results);
  }

  events(
    agentId: string,
    scope: LocalAgentWorkspaceScope,
    query: LocalAgentTurnEventsQuery = {},
  ): BetterResult<LocalAgentTurnEvents, AgentEventsError> {
    const agent = this.get(agentId, scope);

    if (agent.isErr()) return agent;

    const lookup = query.turnId
      ? this.store.getTurnByTurnIdResult(query.turnId)
      : this.store.getLatestTurnResult(agentId);

    if (lookup.isErr()) return lookup;
    const turn = lookup.value;

    if (!turn || turn.agentId !== agentId) {
      return Result.err(new AgentTargetError({
        code: "AGENT_NOT_FOUND",
        target: agentId,
        retryable: false,
        message: query.turnId
          ? `Unknown turn ${query.turnId} for subagent ${agentId}.`
          : `Subagent ${agentId} has no turns.`,
      }));
    }

    return this.store.listTurnEventsResult(turn, query.afterSeq).map((events) => ({
      agentId,
      turnId: turn.turnId,
      status: turn.status,
      events,
    }));
  }

  async stop(
    agentId: string,
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<LocalAgentRecord, AgentStopError>> {
    const record = this.get(agentId, scope);

    if (record.isErr()) return record;

    if (record.value.status === "stopped") return Result.ok(record.value);
    const active = this.activeTurns.get(agentId);

    if (!active) {
      return Result.err(new AgentConflictError({
        code: "AGENT_CONFLICT",
        agentId,
        operation: "stop",
        retryable: false,
        message: `Agent ${agentId} does not have a running turn.`,
      }));
    }

    const driver = this.drivers.get(record.value.providerInstanceId);

    if (!driver?.capabilities.turns.interrupt) {
      return Result.err(new AgentConflictError({
        code: "AGENT_CONFLICT",
        agentId,
        operation: "stop",
        retryable: false,
        message: `Agent ${agentId} provider does not support stopping an active turn.`,
      }));
    }

    active.abortController.abort();
    const settled = await this.settledWithin(active.completion, this.stopTimeoutMs);
    const refreshed = this.get(agentId, scope);

    if (refreshed.isErr() || refreshed.value.status === "stopped") return refreshed;

    return Result.err(new AgentConflictError({
      code: "AGENT_CONFLICT",
      agentId,
      operation: "stop",
      retryable: !settled,
      message: settled
        ? `Agent ${agentId} finished before it could be stopped.`
        : `Agent ${agentId} did not stop within ${this.stopTimeoutMs}ms; its turn is still running.`,
    }));
  }

  private async settledWithin(completion: Promise<void>, timeoutMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });

    try {
      return await Promise.race([completion.then(() => true as const, () => true as const), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.accepting = false;
    for (const controller of this.queuedTurns.values()) controller.abort();
    const turns = Array.from(this.activeTurns.values(), (turn) => turn.completion);
    this.closePromise = (async () => {
      // Closing pooled runtimes is what interrupts provider turns. Waiting for
      // those turns first can strand a provider process indefinitely.
      await this.pool.close();
      const turnResults = await Promise.allSettled(turns);

      for (const result of turnResults) {
        if (result.status === "rejected") {
          this.log("warn", "local_agent_close_failed", { error: errorMessage(result.reason) });
        }
      }
      this.execution.close();
      this.ledger.close();
      this.store.close();
    })();

    return this.closePromise;
  }

  get activeTurnCount(): number {
    return this.activeTurns.size;
  }

  get runtimeCount(): number {
    return this.pool.size;
  }

  async evictIdle(now?: number): Promise<void> {
    await this.pool.evictIdle(now);
  }

  cancelQueued(agentId: string, scope: LocalAgentWorkspaceScope): BetterResult<LocalAgentRecord, AgentLookupError | AgentConflictError> {
    const found = this.get(agentId, scope);
    if (found.isErr()) return found;
    const controller = this.queuedTurns.get(agentId);
    if (!controller) return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT", agentId,
      operation: "cancel_queued", retryable: false, message: "Only a queued, not-yet-started turn may be cancelled here." }));
    const active = this.activeTurns.get(agentId);
    if (!active) return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT", agentId,
      operation: "cancel_queued", retryable: true, message: "Queued turn ownership is unavailable." }));
    controller.abort();
    return this.store.finishTurnResult(agentId, active.turnRowId, { status: "stopped",
      error: "Queued task cancelled before provider invocation.", errorCode: "PROVIDER_CANCELLED", errorRetryable: false });
  }

  async control(input: LocalAgentControlInput): Promise<BetterResult<LocalAgentControlReceipt, AgentContinueError>> {
    const found = this.get(input.agentId, input.scope);
    if (found.isErr()) return found;
    const record = found.value;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.requestKey)) return Result.err(new AgentTargetError({
      code: "TARGET_RESOLUTION_FAILED", target: record.profileName, retryable: false, message: "Invalid control request key.",
    }));
    try { this.ledger.requireScope(input.workRunId, record.workspaceRoot, input.scope.workspaceId); }
    catch (cause) { return Result.err(new AgentScopeError({ code: "WORKSPACE_MISMATCH", agentId: record.id,
      workspaceId: input.scope.workspaceId, operation: "control", retryable: false, cause,
      message: "Control request belongs to a different work run or workspace." })); }
    const requestHash = createHash("sha256").update(JSON.stringify([input.action, input.workRunId,
      input.expectedTurnId, input.prompt])).digest("hex");
    let replay: unknown;
    try { replay = this.store.reserveControlRequest(record.id, input.requestKey, requestHash, input.action); }
    catch (error) { return Result.err(AgentConflictError.is(error) ? error : new AgentStoreError("control_identity", error)); }
    if (replay) return Result.ok(replay as LocalAgentControlReceipt);

    if (input.action === "returnControl") {
      if (record.controlState !== "desktop_owned" || this.activeTurns.has(record.id) || !record.providerSessionId) {
        return this.failControl(input, record, "Desktop ownership cannot be returned while provider identity or active-turn state is unconfirmed.");
      }
      const updated = this.store.setControlState(record.id, "terminal", null, "control_returned");
      const receipt = controlReceipt(updated, input.action);
      this.store.completeControlRequest(record.id, input.requestKey, receipt);
      return Result.ok(receipt);
    }

    const active = this.activeTurns.get(record.id);
    const control = active?.control;
    if (!active || active.workRunId !== input.workRunId || !control || !control.isAlive()
      || control.providerThreadId !== record.providerSessionId || control.providerTurnId !== input.expectedTurnId
      || record.controlState === "desktop_owned" || record.controlState === "reconcile_required") {
      return this.failControl(input, record, "The requested provider turn is not the exact active DevSpace-owned turn. Refresh before controlling it.");
    }
    if (input.action === "steer" && !input.prompt?.trim()) {
      return this.failControl(input, record, "Steering requires a non-empty new direction.");
    }
    try {
      if (input.action === "steer") {
        const accepted = await control.steer(input.prompt!);
        if (accepted.turnId !== control.providerTurnId) throw new Error("Provider returned a different turn identity.");
        const updated = this.store.setControlState(record.id, "devspace_active", control.providerTurnId, "steer_accepted");
        const receipt = controlReceipt(updated, input.action, control.providerTurnId);
        this.store.completeControlRequest(record.id, input.requestKey, receipt);
        return Result.ok(receipt);
      }
      this.store.setControlState(record.id, input.action === "takeover" ? "desktop_pending" : "interrupting",
        control.providerTurnId, input.action === "takeover" ? "takeover_requested" : "interrupt_requested");
      await control.interrupt();
      const timedOut = await waitForTurns([active.completion], 30_000, undefined);
      if (timedOut) throw new Error("Provider acknowledged interruption but did not confirm turn completion in time.");
      const current = this.store.getById(record.id);
      if (!current) throw new Error("Agent disappeared after interruption.");
      const updated = this.store.setControlState(record.id, input.action === "takeover" ? "desktop_owned" : "terminal",
        null, input.action === "takeover" ? "desktop_ownership_granted" : "interrupt_completed");
      const receipt = controlReceipt(updated, input.action, control.providerTurnId);
      this.store.completeControlRequest(record.id, input.requestKey, receipt);
      return Result.ok(receipt);
    } catch (error) {
      void error;
      const current = this.store.setControlState(record.id, "reconcile_required", control.providerTurnId, "control_result_unknown");
      const receipt = { ...controlReceipt(current, input.action, control.providerTurnId), accepted: false, message: "Control result is unconfirmed; do not replay it automatically." };
      this.store.completeControlRequest(record.id, input.requestKey, receipt, "reconcile_required");
      return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT", agentId: record.id, operation: "control_reconciliation",
        retryable: false, message: "Control result is unconfirmed. Reconcile the exact provider turn before further writes." }));
    }
  }

  private failControl(input: LocalAgentControlInput, record: LocalAgentRecord, message: string): BetterResult<never, AgentConflictError> {
    this.store.completeControlRequest(record.id, input.requestKey, { accepted: false, action: input.action, message }, "rejected");
    return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT", agentId: record.id,
      operation: "control", retryable: false, message }));
  }

  private begin(
    record: LocalAgentRecord,
    prompt: string,
    overrides: RunOverrides,
    workspaceId?: string,
    defaults?: { model?: string; effort?: string },
  ): BetterResult<LocalAgentRecord, AgentConflictError | AgentStoreError | AgentTargetError> {
    if (record.controlState === "desktop_owned" || record.controlState === "reconcile_required") {
      return Result.err(new AgentConflictError({ code: "AGENT_CONFLICT", agentId: record.id, operation: "control_owner",
        retryable: false, message: record.controlState === "desktop_owned"
          ? "Codex Desktop owns this thread. Return control from the local project console before continuing."
          : "Thread control requires reconciliation before another provider request." }));
    }
    if (this.activeTurns.has(record.id)) {
      return Result.err(new AgentConflictError({
        code: "AGENT_CONFLICT",
        agentId: record.id,
        operation: "continue",
        retryable: true,
        message: `Agent ${record.id} already has a running turn.`,
      }));
    }

    const providerConfig = this.subagents.providers.find((provider) => provider.id === record.providerInstanceId);
    const effectiveMode = overrides.writeMode ?? record.writeMode;
    const readOnlyDefaults = effectiveMode === "read_only" ? providerConfig?.readOnlyDefaults : undefined;
    const resolvedModel = overrides.model ?? readOnlyDefaults?.model ?? defaults?.model;
    const model = resolvedModel ?? record.model;
    const resolvedEffort = overrides.effort ?? readOnlyDefaults?.effort ?? defaults?.effort;
    const requestedEffort = resolvedEffort ?? record.effort;
    let effort: string | undefined;
    try { effort = limitedReasoningEffort(providerConfig, model, requestedEffort); }
    catch (error) { return Result.err(new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: record.profileName,
      retryable: false, message: error instanceof Error ? error.message : "Reasoning policy rejected the request." })); }
    this.log("info", "agent_reasoning_resolved", { agentId: record.id, provider: record.providerInstanceId, model,
      requestedEffort, effectiveEffort: effort, capped: effort !== requestedEffort,
      source: overrides.effort !== undefined ? "caller" : readOnlyDefaults?.effort !== undefined ? "read_only_default" : "target_or_session_default" });
    overrides = { ...overrides, model: resolvedModel, effort: effort === requestedEffort ? resolvedEffort : effort };
    let executionId: string;
    try {
      this.ledger.assertAgentUsable(record.id);
      const prior = this.ledger.latestExecution(record.id);
      const priorRun = prior ? this.ledger.run(prior.run_id) : undefined;
      const reusable = !overrides.workRunId && priorRun?.status === "running" && JSON.parse(priorRun.origin).entryPoint === "devspace_cli"
        ? priorRun.id : undefined;
      const work = overrides.workRunId || reusable
        ? this.ledger.requireScope(overrides.workRunId ?? reusable!, record.workspaceRoot, workspaceId)
        : this.ledger.begin({ root: record.workspaceRoot, workspaceId, workItemId: record.workItemId ?? `agent-${record.id}`,
          runKey: `cli-${randomUUID()}`, title: `DevSpace · ${record.workItemId ?? record.id}`.slice(0, 160),
          origin: { entryPoint: "devspace_cli", evidence: "server_entry" } });
      executionId = this.ledger.beginExecution({ runId: work.id, agentId: record.id, provider: record.driver,
        model: overrides.model ?? defaults?.model, effort: overrides.effort ?? defaults?.effort });
    } catch (error) { return Result.err(new AgentStoreError("work_accounting", error,
      "Unable to establish work ownership; inspect the task/thread state before provider invocation.")); }

    // Resolve effective capability BEFORE choosing the source lock, not after it.
    const analysisOnly = effectiveMode === "read_only" && this.drivers.get(record.providerInstanceId)?.readOnlyConcurrency === true;
    overrides = { ...overrides, writeMode: effectiveMode };
    const requirement = { workspaceRoot: record.workspaceRoot, kind: "agent" as const, agentId: record.id,
      threadKey: record.providerSessionId ? `${record.providerInstanceId}:${record.providerSessionId}` : undefined,
      access: analysisOnly ? "read" as const : "write" as const,
      resources: [...new Set([...(analysisOnly ? [] : this.subagents.sharedResources ?? []), ...overrides.resources ?? []])],
      maxConcurrentAgents: this.subagents.maxConcurrentAgents ?? 2,
      maxConcurrentReaders: this.subagents.maxConcurrentReaders ?? 2 };
    let claim: ExecutionClaim | undefined;
    let ticket: ExecutionTicket | undefined;
    const waitMs = this.subagents.queueWaitMs ?? 300_000;
    try {
      try { claim = this.execution.acquire(requirement); }
      catch (error) {
        if (!(error instanceof ExecutionConflictError) || waitMs === 0) throw error;
        ticket = this.execution.enqueue(requirement, waitMs);
      }
    } catch (error) {
      this.store.updateResult(record.id, { status: "stopped", errorCode: "AGENT_CONFLICT", errorRetryable: true,
        error: "Local admission failed before provider invocation; previous successful results remain recoverable." });
      this.ledger.providerNotRequested(executionId);
      this.ledger.endExecution(executionId, "failed");
      if (error instanceof ExecutionConflictError) return Result.err(new AgentConflictError({
        code: "AGENT_CONFLICT", agentId: error.agentId, operation: "admission", retryable: true, message: error.message,
      }));
      return Result.err(new AgentStoreError("admission", error,
        "Unable to establish an execution claim; provider was not invoked."));
    }

    // Resolve defaults for this turn, rather than inheriting a previous read-only turn.
    overrides = {
      ...overrides,
      model: overrides.model ?? readOnlyDefaults?.model ?? defaults?.model,
      effort: overrides.effort ?? readOnlyDefaults?.effort ?? defaults?.effort,
    };
    const begun = this.store.beginTurnResult(record.id, {
      turnId: createLocalAgentTurnId(),
      prompt,
      model: overrides.model ?? record.model,
      effort: overrides.effort ?? record.effort,
      writeMode: overrides.writeMode ?? record.writeMode,
    });
    if (begun.isErr()) { claim?.release(); ticket?.cancel(); this.ledger.endExecution(executionId, "failed"); return begun; }
    const updated = ticket
      ? this.store.updateResult(record.id, { status: "queued" })
      : Result.ok(begun.value.agent);
    if (updated.isErr()) {
      this.store.finishTurnResult(record.id, begun.value.turn.id, { status: "failed",
        error: updated.error.message, errorCode: updated.error.code, errorRetryable: updated.error.retryable });
      claim?.release(); ticket?.cancel(); this.ledger.endExecution(executionId, "failed"); return updated;
    }
    const controller = new AbortController();
    const events = new TurnEventLog(this.store, begun.value.turn, (fields) => this.log("warn", "agent_event_persistence_failed", fields));
    events.record({ type: "turn_started" });
    if (ticket) this.queuedTurns.set(record.id, controller);
    // Defer invocation until after the tracking entry is visible. This keeps
    // cleanup correct even if runTurn later gains a synchronous completion path.
    const turn = Promise.resolve().then(async () => {
      try {
        while (!claim && ticket) {
          if (controller.signal.aborted || !this.accepting) throw new Error("Queue cancelled before provider invocation.");
          claim = ticket.tryAcquire();
          if (!claim) await delay(100, undefined, { signal: controller.signal });
        }
        this.queuedTurns.delete(record.id);
        if (controller.signal.aborted || !this.accepting) throw new Error("Queue cancelled before provider invocation.");
        const running = this.store.updateResult(record.id, { status: "running" });
        if (running.isErr()) throw running.error;
        await this.runTurn(running.value, begun.value.turn, events, prompt, overrides, workspaceId, claim, analysisOnly, executionId, controller.signal);
      } catch (error) {
        const existing = this.store.getById(record.id);
        // runTurn already persisted its own error; don't relabel it a queue failure.
        const activeTurn = this.store.getTurnById(begun.value.turn.id);
        if (existing && activeTurn?.status === "running") this.store.finishTurnResult(record.id, begun.value.turn.id, {
          status: controller.signal.aborted ? "stopped" : "failed",
          error: controller.signal.aborted ? "Queued turn cancelled before provider invocation." : "Execution could not leave the local queue; inspect its claim.",
          errorCode: controller.signal.aborted ? "PROVIDER_CANCELLED" : "AGENT_CONFLICT", errorRetryable: true,
        });
        if (!ticket) throw error;
      }
    }).finally(() => {
      try {
        const terminal = this.store.getById(record.id)?.status;
        this.ledger.endExecution(executionId, terminal === "idle" ? "completed" : terminal === "stopped" ? "cancelled" : "failed");
      } finally {
        this.queuedTurns.delete(record.id);
        const current = this.store.getById(record.id);
        if (current && ["devspace_active", "interrupting", "desktop_pending"].includes(current.controlState)) {
          this.store.setControlState(record.id, "terminal", null, "turn_finished");
        }
        ticket?.cancel(); claim?.release(); this.activeTurns.delete(record.id);
      }
    });
    const ownedWorkRunId = this.ledger.execution(executionId).run_id;
    this.activeTurns.set(record.id, { turnRowId: begun.value.turn.id, completion: turn, workRunId: ownedWorkRunId, abortController: controller });
    void turn.catch(() => undefined);
    return Result.ok(updated.value);
  }

  private async runTurn(
    record: LocalAgentRecord,
    turn: LocalAgentTurnRecord,
    events: TurnEventLog,
    prompt: string,
    overrides: RunOverrides,
    workspaceId?: string,
    claim?: ExecutionClaim,
    analysisOnly = false,
    executionId?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const startedAt = Date.now();
    const turnId = turn.id;
    const persistRunError = (error: LocalAgentError) => this.persistRunError(record, turnId, events, error, startedAt);
    this.log("info", "agent_run_started", {
      providerInstanceId: record.providerInstanceId,
      driver: record.driver,
      agentId: record.id,
      turnId: turn.turnId,
      providerSessionIdPrefix: record.providerSessionId?.slice(0, 8),
    });

    try {
      const authorized = this.authorizeWorkspace(record.workspaceRoot, workspaceId, "run");

      if (authorized.isErr()) {
        persistRunError(authorized.error);

        return;
      }

      const workspaceRoot = authorized.value;
      this.ledger.assertAgentUsable(record.id);
      try { verifyHostContext(workspaceRoot, overrides.context); }
      catch (error) {
        this.persistRunError(record, turnId, events, new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: record.profileName,
          retryable: false, message: error instanceof Error ? error.message : "Host context is no longer valid." }), startedAt);
        return;
      }
      const authorizedRecord = workspaceRoot === record.workspaceRoot
        ? record
        : { ...record, workspaceRoot };

      const profiles = await this.loadProfilesResult(workspaceRoot, record.profileName);

      if (profiles.isErr()) {
        persistRunError(profiles.error);

        return;
      }

      if (signal?.aborted) { persistRunError(localAgentCancelledError(record.driver, "run")); return; }
      const profile = this.profileForRecordResult(record, profiles.value);

      if (profile.isErr()) {
        persistRunError(profile.error);

        return;
      }

      const input = this.buildRunInputResult(authorizedRecord, profile.value, prompt, overrides);

      if (input.isErr()) {
        persistRunError(input.error);

        return;
      }

      const driver = this.driverResult(record.providerInstanceId, "run", record.id, record.driver);

      if (driver.isErr()) {
        persistRunError(driver.error);

        return;
      }
      input.value.analysisOnly = analysisOnly;
      input.value.workspaceRoot = record.worktreePath ?? workspaceRoot;
      if (record.workspaceId && record.driver === "codex" && !record.worktreePath) {
        input.value.managedWorktreeSource = this.managedWorkspaceSource?.(workspaceRoot, record.workspaceId);
      }
      if (executionId) this.ledger.requestedConfiguration(executionId, input.value.model, input.value.effort);
      if (executionId) input.value.sessionLabel = this.ledger.sessionTitle(this.ledger.execution(executionId).run_id, record.id);
      const context: LocalAgentRuntimeContext = {
        agentId: record.id,
        providerInstanceId: record.providerInstanceId,
        provider: driver.value.provider,
        workspaceRoot: record.worktreePath ?? workspaceRoot,
        providerSessionId: record.providerSessionId,
        writeMode: input.value.writeMode,
        model: input.value.model,
        effort: input.value.effort,
        agentDir: this.agentDir,
      };

      const callbacks: LocalAgentRunCallbacks = {
        onNotRequested: executionId ? () => { this.ledger.providerNotRequested(executionId); } : undefined,
        onActivity: (activity) => {
          const saved = this.store.recordActivityResult(record.id, activity);
          if (saved.isErr()) this.log("warn", "agent_progress_persistence_failed", { agentId: record.id, errorCode: saved.error.code });
        },
        onThreadInfo: executionId ? (observation) => { this.ledger.attachThread(executionId, observation); } : undefined,
        onNameResult: executionId ? (success) => { this.ledger.nameResult(executionId, success); } : undefined,
        onRequest: executionId ? () => { this.ledger.requestStarted(executionId); } : undefined,
        onTurnStarted: executionId ? (turnId) => { this.ledger.turnStarted(executionId, turnId); } : undefined,
        onControlReady: (control) => {
          const active = this.activeTurns.get(record.id);
          if (!active || active.turnRowId !== turnId || active.workRunId !== this.ledger.execution(executionId!).run_id) {
            throw new Error("Active turn ownership changed before provider control became ready.");
          }
          active.control = control;
          this.store.setControlState(record.id, "devspace_active", control.providerTurnId, "turn_control_ready");
        },
        onProviderFinished: executionId ? () => { this.ledger.providerFinished(executionId); } : undefined,
        onUsage: (usage) => {
          const saved = this.store.recordUsageResult(record.id, usage);
          if (saved.isErr()) this.log("warn", "agent_usage_persistence_failed", { agentId: record.id, errorCode: saved.error.code });
          if (executionId) this.ledger.usage(executionId, usage);
        },
        onSessionId: (providerSessionId) => {
          claim?.bindThread(`${record.providerInstanceId}:${providerSessionId}`);
          const current = this.store.getByIdResult(record.id);

          if (current.isErr()) throw current.error;

          if (!current.value || current.value.providerSessionId === providerSessionId) return;
          const updated = this.store.updateResult(record.id, { providerSessionId });

          if (updated.isErr()) throw updated.error;
        },
        onEvent: (event) => events.recordActivity(event),
        onHistoryHandoff: (handoff) => {
          claim?.bindThread(`${record.providerInstanceId}:${handoff.threadId}`);
          const updated = this.store.updateResult(record.id, {
            providerSessionId: handoff.threadId,
            recoveryType: handoff.type,
            parentProviderSessionId: handoff.parentThreadId,
          });
          if (updated.isErr()) throw updated.error;
        },
      };
      // An older/uninstrumented Codex adapter must never turn unknown paid work into zero.
      if (executionId && record.driver === "codex") this.ledger.providerDispatchStarted(executionId);
      if (executionId && record.driver === "codex" && !driver.value.reportsWorkLifecycle) this.ledger.requestStarted(executionId);
      const result = await this.pool.run(driver.value, context, { ...input.value, signal }, callbacks);

      if (result.isErr()) {
        persistRunError(result.error);

        return;
      }

      const runResult = result.value;
      if (analysisOnly) {
        try { verifyHostContext(workspaceRoot, overrides.context); }
        catch {
          this.persistRunError(record, turnId, events, new AgentTargetError({ code: "TARGET_RESOLUTION_FAILED", target: record.profileName,
            retryable: false, message: "Input changed during analysis; this conclusion is not a verified result for the current source. Refresh the host context." }), startedAt);
          return;
        }
      }
      const current = this.store.getByIdResult(record.id);

      if (current.isErr()) throw current.error;

      if (!current.value) return;
      if (executionId) this.ledger.saveResponse(executionId, runResult.finalResponse);
      events.record({ type: "turn_completed", status: "completed" });

      const updated = this.store.finishTurnResult(record.id, turnId, {
        providerSessionId: runResult.providerSessionId ?? current.value.providerSessionId,
        contextSignature: createHash("sha256").update(JSON.stringify([record.providerInstanceId, input.value.model, input.value.effort,
          input.value.writeMode, profile.value?.body ?? "", "host-first-v1"])).digest("hex"),
        status: "completed",
        response: runResult.finalResponse,
      });

      if (updated.isErr()) throw updated.error;
      this.log("info", "agent_run_completed", {
        providerInstanceId: updated.value.providerInstanceId,
        driver: updated.value.driver,
        agentId: updated.value.id,
        providerSessionIdPrefix: updated.value.providerSessionId?.slice(0, 8),
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    } catch (error) {
      if (isLocalAgentError(error)) {
        persistRunError(error);

        return;
      }

      events.record({ type: "turn_completed", status: "failed", errorCode: "AGENT_INTERNAL_ERROR" });

      const persisted = this.store.finishTurnResult(record.id, turnId, {
        status: "failed",
        error: "Unexpected internal subagent failure.",
        errorCode: "AGENT_INTERNAL_ERROR",
        errorRetryable: false,
      });

      this.log("error", "agent_run_failed", {
        providerInstanceId: record.providerInstanceId,
        driver: record.driver,
        agentId: record.id,
        providerSessionIdPrefix: record.providerSessionId?.slice(0, 8),
        durationMs: Math.max(0, Date.now() - startedAt),
        error: "Unexpected internal subagent failure.",
        errorType: error instanceof Error ? error.name : jsonKind(error),
        persistenceFailed: persisted.isErr(),
      });
      throw error;
    }
  }

  private persistRunError(
    record: LocalAgentRecord,
    turnId: number,
    events: TurnEventLog,
    error: LocalAgentError,
    startedAt: number,
  ): void {
    const stopped = AgentProviderCancelledError.is(error);
    const status = stopped ? "stopped" : "failed";
    events.record({ type: "turn_completed", status, errorCode: error.code });

    const persisted = this.store.finishTurnResult(record.id, turnId, {
      status,
      error: error.message,
      errorCode: error.code,
      errorRetryable: error.retryable,
      errorDetail: stopped ? undefined : providerErrorDetail(error),
    });

    this.log(stopped ? "info" : "error", stopped ? "agent_run_stopped" : "agent_run_failed", {
      providerInstanceId: record.providerInstanceId,
      driver: record.driver,
      agentId: record.id,
      providerSessionIdPrefix: record.providerSessionId?.slice(0, 8),
      durationMs: Math.max(0, Date.now() - startedAt),
      errorCode: error.code,
      error: error.message,
      causeType: safeCauseType("cause" in error ? error.cause : undefined),
      persistenceFailed: persisted.isErr(),
    });
  }

  private buildRunInputResult(
    record: LocalAgentRecord,
    profile: LocalAgentProfile | undefined,
    prompt: string,
    overrides: RunOverrides,
  ): BetterResult<LocalAgentRunInput, AgentTargetError> {
    const isRawProvider = record.profileName === record.providerInstanceId;

    if (!profile && !isRawProvider) {
      return Result.err(new AgentTargetError({
        code: "UNKNOWN_TARGET",
        target: record.profileName,
        provider: record.providerInstanceId,
        retryable: false,
        message: `Subagent profile not found: ${record.profileName}.`,
      }));
    }

    const body = profile?.body.trim();
    const stableSlot = this.drivers.get(record.providerInstanceId)?.persistentProfileInstructions === true;
    const taskPrompt = contextPrompt(prompt, overrides.context);
    const fullPrompt = body && !stableSlot ? `${body}\n\nTask:\n${taskPrompt}` : taskPrompt;
    return Result.ok({
      prompt: fullPrompt,
      profileInstructions: stableSlot ? body : undefined,
      workspaceRoot: record.workspaceRoot,
      providerSessionId: record.providerSessionId,
      writeMode: overrides.writeMode
        ?? record.writeMode,
      model: record.model ?? profile?.model,
      effort: record.effort ?? profile?.effort,
      modelOverrideRequested: overrides.model !== undefined,
      effortOverrideRequested: overrides.effort !== undefined,
      requestKey: overrides.requestKey,
      historyHandoff: this.subagents.providers.find((provider) => provider.id === record.providerInstanceId)?.historyHandoff,
    });
  }

  private profileForRecordResult(
    record: LocalAgentRecord,
    profiles: readonly LocalAgentProfile[],
  ): BetterResult<LocalAgentProfile | undefined, AgentTargetError> {
    // Profiles win over provider instances of the same name, matching start-time target resolution.
    // A same-name profile for another provider instance would not match the runtime that executes the turn.
    const profile = profiles.find(
      (candidate) => candidate.name === record.profileName && candidate.provider === record.providerInstanceId,
    );

    if (!profile && record.profileName === record.providerInstanceId) return Result.ok(undefined);

    if (!profile) {
      return Result.err(new AgentTargetError({
        code: "UNKNOWN_TARGET",
        target: record.profileName,
        provider: record.providerInstanceId,
        retryable: false,
        message: `Subagent profile not found: ${record.profileName}.`,
      }));
    }

    if (profile.disabled) {
      return Result.err(new AgentTargetError({
        code: "PROVIDER_DISABLED",
        target: profile.name,
        provider: profile.provider,
        retryable: false,
        message: `Subagent profile is disabled: ${profile.name}.`,
      }));
    }

    return Result.ok(profile);
  }

  private driverResult(
    providerInstanceId: string,
    operation: string,
    agentId?: string,
    expectedDriver?: LocalAgentDriverKind,
  ): BetterResult<LocalAgentDriver, AgentTargetError> {
    const driver = this.drivers.get(providerInstanceId);

    if (!driver) {
      return Result.err(new AgentTargetError({
        code: "PROVIDER_NOT_CONFIGURED",
        target: agentId ?? providerInstanceId,
        provider: providerInstanceId,
        operation,
        retryable: false,
        message: `No local agent driver is configured for provider instance: ${providerInstanceId}.`,
      }));
    }

    if (expectedDriver && driver.provider !== expectedDriver) {
      return Result.err(new AgentTargetError({
        code: "PROVIDER_NOT_CONFIGURED",
        target: agentId ?? providerInstanceId,
        provider: providerInstanceId,
        operation,
        retryable: false,
        message: `Provider instance ${providerInstanceId} now uses ${driver.provider}; this agent was created with ${expectedDriver}.`,
      }));
    }

    return Result.ok(driver);
  }

  private providerEnabledResult(
    providerInstanceId: string,
    target: string,
    operation: string,
  ): BetterResult<void, AgentTargetError> {
    const configured = subagentProviderConfig(this.subagents, providerInstanceId);

    if (!configured) {
      return Result.err(new AgentTargetError({
        code: "PROVIDER_NOT_CONFIGURED",
        target,
        provider: providerInstanceId,
        operation,
        retryable: false,
        message: `Subagent provider instance is not configured: ${providerInstanceId}.`,
      }));
    }

    if (isSubagentProviderEnabled(this.subagents, providerInstanceId)) return Result.ok(undefined);

    return Result.err(new AgentTargetError({
      code: "PROVIDER_DISABLED",
      target,
      provider: providerInstanceId,
      operation,
      retryable: false,
      message: `Subagent provider is disabled: ${providerInstanceId}.`,
    }));
  }

  private providerAvailableResult(
    providerInstanceId: string,
    driver: LocalAgentDriver,
    operation: string,
    agentId?: string,
  ): BetterResult<void, AgentProviderUnavailableError> {
    const availability = this.providerAvailability?.(providerInstanceId);

    if (!availability || availability.available) return Result.ok(undefined);

    return Result.err(new AgentProviderUnavailableError({
      code: "PROVIDER_UNAVAILABLE",
      provider: driver.provider,
      agentId,
      operation,
      retryable: true,
      message: `${providerInstanceId} provider is not available: ${availability.reason ?? "provider preflight failed"}.`,
    }));
  }

  private acceptingResult(
    operation: string,
    agentId?: string,
  ): BetterResult<void, AgentConflictError> {
    if (this.accepting) return Result.ok(undefined);

    return Result.err(new AgentConflictError({
      code: "AGENT_CONFLICT",
      agentId,
      operation,
      retryable: false,
      message: "Local agent manager is closed.",
    }));
  }

  private authorizeWorkspace(
    workspaceRoot: string,
    workspaceId: string | undefined,
    operation: string,
  ): BetterResult<string, AgentScopeError> {
    const normalized = resolve(workspaceRoot);

    if (!workspaceId || !this.allowedRoots) return Result.ok(normalized);

    try {
      return Result.ok(assertAllowedPath(normalized, [...this.allowedRoots]));
    } catch (cause) {
      // A persisted managed worktree can live outside the source checkout's allowed root.
      try {
        if (this.managedWorkspaceSource?.(normalized, workspaceId)) return Result.ok(normalized);
      } catch {
        // Preserve the original containment failure below.
      }

      return Result.err(new AgentScopeError({
        code: "WORKSPACE_NOT_ALLOWED",
        operation,
        retryable: false,
        cause,
        message: "Workspace root is outside configured allowed roots.",
      }));
    }
  }

  private writeModeResult(
    record: LocalAgentRecord,
    requested: LocalAgentWriteMode | undefined,
  ): BetterResult<void, AgentConflictError> {
    if (!requested || writeModeRank(requested) <= writeModeRank(record.writeMode)) {
      return Result.ok(undefined);
    }

    return Result.err(new AgentConflictError({
      code: "AGENT_CONFLICT",
      agentId: record.id,
      operation: "continue",
      retryable: false,
      message: `Subagent ${record.id} cannot expand write authority from ${record.writeMode} to ${requested}.`,
    }));
  }

  private agentWorkspaceResult(
    record: LocalAgentRecord,
    scope: LocalAgentWorkspaceScope,
    operation: string,
  ): BetterResult<void, AgentScopeError> {
    const workspaceRoot = this.authorizeWorkspace(scope.workspaceRoot, scope.workspaceId, operation);

    if (workspaceRoot.isErr()) return workspaceRoot;
    const idMismatch = scope.workspaceId !== undefined && record.workspaceId !== scope.workspaceId;

    if (workspaceRoot.value !== record.workspaceRoot || idMismatch) {
      return Result.err(new AgentScopeError({
        code: "WORKSPACE_MISMATCH",
        agentId: record.id,
        workspaceId: scope.workspaceId,
        operation,
        retryable: false,
        message: `Subagent ${record.id} belongs to a different workspace.`,
      }));
    }

    return Result.ok(undefined);
  }

  private async loadProfilesResult(
    workspaceRoot: string,
    target: string,
  ): Promise<BetterResult<LocalAgentProfile[], AgentTargetError>> {
    try {
      return Result.ok(await this.loadProfiles(workspaceRoot));
    } catch (cause) {
      if (isProgrammerDefect(cause)) throw cause;

      return Result.err(new AgentTargetError({
        code: "TARGET_RESOLUTION_FAILED",
        target,
        retryable: false,
        cause,
        message: "Unable to load subagent profiles.",
      }));
    }
  }

  private log(
    level: "info" | "warn" | "error",
    event: string,
    fields: JsonObject,
  ): void {
    this.logger?.(level, event, fields);
  }
}

export function createLocalAgentManager(options: LocalAgentManagerOptions): LocalAgentManager {
  return new LocalAgentManager(options);
}

/**
 * Appends one turn's events to the store within fixed count and size bounds.
 * The last slot is reserved so a follower always sees turn_completed.
 */
class TurnEventLog {
  private seq = 0;
  private bytes = 0;
  private dropped = 0;
  private completed = false;

  constructor(
    private readonly store: LocalAgentStore,
    private readonly turn: LocalAgentTurnRecord,
    private readonly warn: (fields: JsonObject) => void,
  ) {}

  recordActivity(event: Parameters<NonNullable<LocalAgentRunCallbacks["onEvent"]>>[0]): void {
    try {
      const sanitized = sanitizeActivityEvent(event);

      if (sanitized) this.record(sanitized);
    } catch (error) {
      // Visibility must never fail the turn it observes.
      this.warn({ turnId: this.turn.turnId, error: errorMessage(error) });
    }
  }

  record(event: LocalAgentTurnEventBody): void {
    if (this.completed) return;
    const terminal = event.type === "turn_completed";
    this.completed = terminal;
    const body = terminal && this.dropped > 0 ? { ...event, droppedEvents: this.dropped } : event;
    const size = JSON.stringify(body).length;

    if (!terminal && (this.seq >= MAX_TURN_EVENTS - 1 || this.bytes + size > MAX_TURN_EVENT_BYTES)) {
      this.dropped += 1;

      return;
    }

    this.seq += 1;
    this.bytes += size;
    const appended = this.store.appendTurnEventResult(this.turn, this.seq, body, new Date().toISOString());

    if (appended.isErr()) this.warn({ turnId: this.turn.turnId, error: appended.error.message });
  }
}

function errorMessage(error: WireInput): string {
  return error instanceof Error ? error.message : String(error);
}

function safeCauseType(cause: unknown): string | undefined {
  if (cause instanceof Error) return cause.name;

  if (cause && isObjectValue(cause) && Object.hasOwn(cause, "error")) {
    // SAFETY: The surrounding checks or construction already match this type.
    const nested = (cause as { error?: unknown }).error;

    if (nested instanceof Error) return nested.name;
  }

  return cause === undefined ? undefined : jsonKind(cause);
}

function agentNotFound(agentId: string): AgentTargetError {
  return new AgentTargetError({
    code: "AGENT_NOT_FOUND",
    target: agentId,
    retryable: false,
    message: `Unknown subagent id: ${agentId}.`,
  });
}

function dispatchConflict(agentId: string): AgentConflictError {
  return new AgentConflictError({
    code: "AGENT_CONFLICT",
    agentId,
    operation: "start",
    retryable: false,
    message: `Subagent id ${agentId} is already owned by a different dispatch.`,
  });
}

function writeModeRank(writeMode: LocalAgentWriteMode): number {
  switch (writeMode) {
    case "read_only": return 0;
    case "allowed": return 1;
    case "full_access": return 2;
  }
}

function dispatchSignature(
  input: StartLocalAgentInput,
  workspaceRoot: string,
  model: string | undefined,
  effort: string | undefined,
): string | undefined {
  if (!input.agentId) return undefined;

  return createHash("sha256").update(JSON.stringify([
    input.workspaceId ?? null,
    workspaceRoot,
    input.target,
    input.prompt,
    model ?? null,
    effort ?? null,
    input.writeMode ?? "allowed",
    // Appended only when set, so signatures of ordinary dispatches stay as they were.
    ...(input.worktree ? [{ worktree: input.worktree.branch ?? null }] : []),
  ])).digest("hex");
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

async function waitForTurns(
  turns: readonly Promise<void>[],
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;

  const timeout = timeoutMs === undefined
    ? undefined
    : new Promise<"timeout">((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout("timeout"), timeoutMs);
      });

  const aborted = signal
    ? new Promise<"aborted">((resolveAbort) => {
        onAbort = () => resolveAbort("aborted");

        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;

  try {
    const result = await Promise.race([
      Promise.allSettled(turns).then(() => "completed" as const),
      ...(timeout ? [timeout] : []),
      ...(aborted ? [aborted] : []),
    ]);

    return result === "timeout";
  } finally {
    if (timer) clearTimeout(timer);

    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function waitResultFromTurn(turn: LocalAgentTurnRecord, timedOut: boolean): LocalAgentWaitResult {
  return { ...waitBodyFromTurn(turn, timedOut), turnId: turn.turnId };
}

function waitBodyFromTurn(turn: LocalAgentTurnRecord, timedOut: boolean): LocalAgentWaitResult {
  switch (turn.status) {
    case "running":
      return { id: turn.agentId, status: "running", ...optionalFields(timedOut ? { wait: "timeout" } : undefined) };
    case "completed":
      return {
        id: turn.agentId,
        status: "completed",
        ...optionalFields(turn.response === undefined ? undefined : { response: turn.response }),
      };
    case "failed":
      return { id: turn.agentId, status: "failed", error: turnFailure(turn) };
    case "stopped":
      return {
        id: turn.agentId,
        status: "stopped",
        ...optionalFields(hasTurnFailure(turn) ? { error: turnFailure(turn) } : undefined),
      };
  }
}

function waitResultFromAgent(agent: LocalAgentRecord, timedOut: boolean): LocalAgentWaitResult {
  const body = waitBodyFromAgent(agent, timedOut);

  return agent.latestTurnId ? { ...body, turnId: agent.latestTurnId } : body;
}

function waitBodyFromAgent(agent: LocalAgentRecord, timedOut: boolean): LocalAgentWaitResult {
  switch (agent.status) {
    case "starting":
    case "queued":
    case "running":
      return { id: agent.id, status: "running", ...optionalFields(timedOut ? { wait: "timeout" } : undefined) };
    case "idle":
      return {
        id: agent.id,
        status: "completed",
        ...optionalFields(agent.latestResponse === undefined ? undefined : { response: agent.latestResponse }),
      };
    case "error":
      return {
        id: agent.id,
        status: "failed",
        error: {
          code: agent.errorCode ?? "AGENT_FAILED",
          message: agent.error ?? "Subagent failed without an error message.",
          retryable: agent.errorRetryable ?? false,
          ...optionalFields(agent.errorDetail ? { detail: agent.errorDetail } : undefined),
        },
      };
    case "stopped":
      return {
        id: agent.id,
        status: "stopped",
        ...optionalFields(agent.error || agent.errorCode || agent.errorRetryable !== undefined ? { error: {
              code: agent.errorCode ?? "AGENT_STOPPED",
              message: agent.error ?? "Subagent stopped.",
              retryable: agent.errorRetryable ?? false,
            } } : undefined),
      };
  }
}

function hasTurnFailure(turn: LocalAgentTurnRecord): boolean {
  return turn.error !== undefined || turn.errorCode !== undefined || turn.errorRetryable !== undefined;
}

function turnFailure(turn: LocalAgentTurnRecord): LocalAgentFailure {
  return {
    code: turn.errorCode ?? "AGENT_FAILED",
    message: turn.error ?? "Subagent failed without an error message.",
    retryable: turn.errorRetryable ?? false,
    ...optionalFields(turn.errorDetail ? { detail: turn.errorDetail } : undefined),
  };
}

function controlReceipt(record: LocalAgentRecord, action: AgentControlAction, providerTurnId = record.providerTurnId): LocalAgentControlReceipt {
  if (!record.providerSessionId) throw new Error("Managed provider thread identity is unavailable.");
  return { agentId: record.id, action, accepted: true, providerThreadId: record.providerSessionId,
    ...(providerTurnId ? { providerTurnId } : {}),
    controlState: record.controlState, controlRevision: record.controlRevision };
}
