import type { Result } from "better-result";
import type { AgentProviderError } from "./local-agent-errors.js";
import type { ProviderThreadObservation } from "./work-ledger.js";
import type { AgentUsageObservation } from "./agent-usage.js";
import type { AgentActivity } from "./agent-progress.js";
import type { LocalAgentActivityEvent } from "./local-agent-events.js";
import type {
  LocalAgentDriverKind,
  LocalAgentProviderInstanceId,
} from "./local-agent-provider.js";

export type LocalAgentWriteMode = "read_only" | "allowed" | "full_access";

export interface LocalAgentRunInput {
  prompt: string;
  workspaceRoot: string;
  /** Authorized source repository from the persisted managed workspace. */
  managedWorktreeSource?: string;
  providerSessionId?: string;
  writeMode?: LocalAgentWriteMode;
  model?: string;
  effort?: string;
  modelOverrideRequested?: boolean;
  effortOverrideRequested?: boolean;
  /** Adapter-owned strict static-analysis policy; never just a prompt assertion. */
  analysisOnly?: boolean;
  /** Stable profile slot, separate from each new user task. */
  profileInstructions?: string;
  sessionLabel?: string;
  /** Stable identity for this new continuation request. Required for history handoff. */
  requestKey?: string;
  /** Owner-controlled compatibility policy. This is not native history resume. */
  historyHandoff?: "disabled" | "verified-unsupported";
  signal?: AbortSignal;
}

export interface LocalAgentRunResult {
  provider: LocalAgentDriverKind;
  providerSessionId: string | null;
  finalResponse: string;
  items: unknown[];
}

/** Exact, live provider connection that owns one active turn. */
export interface LocalAgentTurnControl {
  readonly providerThreadId: string;
  readonly providerTurnId: string;
  steer(prompt: string): Promise<{ turnId: string }>;
  interrupt(): Promise<void>;
  isAlive(): boolean;
}

export interface LocalAgentRunCallbacks {
  /** Positive adapter evidence: failure occurred before any inference dispatch. */
  onNotRequested?: () => void;
  onThreadInfo?: (observation: ProviderThreadObservation) => void | Promise<void>;
  onNameResult?: (success: boolean) => void;
  onRequest?: () => void | Promise<void>;
  onTurnStarted?: (turnId: string) => void | Promise<void>;
  onControlReady?: (control: LocalAgentTurnControl) => void | Promise<void>;
  onProviderFinished?: () => void;
  onUsage?: (observation: AgentUsageObservation) => void;
  onActivity?: (activity: AgentActivity) => void;
  /**
   * Called as soon as a provider creates or resolves a durable continuation
   * identity. The callback is awaited before the provider starts work that
   * could otherwise fail and lose that identity.
   */
  onSessionId?: (providerSessionId: string) => void | Promise<void>;
  /** Records a new-thread compatibility lineage before any handoff turn starts. */
  onHistoryHandoff?: (handoff: { type: "fresh_thread_handoff"; parentThreadId: string; threadId: string }) => void | Promise<void>;
  /**
   * Receives normalized activity while the turn runs. It never throws, so
   * drivers may call it inline from their provider event loop.
   */
  onEvent?: (event: LocalAgentActivityEvent) => void;
}

export interface LocalAgentRuntimeContext {
  agentId: string;
  providerInstanceId: LocalAgentProviderInstanceId;
  provider: LocalAgentDriverKind;
  workspaceRoot: string;
  providerSessionId?: string;
  writeMode?: LocalAgentWriteMode;
  model?: string;
  effort?: string;
  agentDir?: string;
}

export type LocalAgentRuntimeScope = "instance" | "workspace" | "agent";

export type LocalAgentRuntimeAuthority = "none" | "write_mode" | "full_access_boundary";

export interface LocalAgentRuntimePolicy {
  scope: LocalAgentRuntimeScope;
  authority?: LocalAgentRuntimeAuthority;
  idleTimeoutMs?: number;
  sessionIdleTimeoutMs?: number;
}

export interface LocalAgentCapabilities {
  sessions: { resume: boolean; close: boolean };
  /** `streaming` means the driver reports messages and tool activity while a turn runs. */
  turns: { interrupt: boolean; streaming: boolean };
  configuration: { modelOverride: boolean; effortOverride: boolean };
  permissions: { enforcement: "native" | "client-boundary" | "unsupported" };
  mcp: { supported: boolean };
}

/**
 * A runtime is deliberately disposable. Nothing from this interface is
 * persisted; the provider session ID in LocalAgentStore is the continuation
 * identity used when a later runtime is created.
 */
export interface LocalAgentRuntime {
  readonly provider: LocalAgentDriverKind;
  run(
    input: LocalAgentRunInput,
    callbacks?: LocalAgentRunCallbacks,
  ): Promise<Result<LocalAgentRunResult, AgentProviderError>>;
  releaseSession(providerSessionId: string): Promise<void>;
  close(): Promise<void>;
  isAlive(): boolean;
}

/** A model a harness reports as selectable. `id` is exactly what `--model` and profile `model` accept. */
export interface LocalAgentModel {
  id: string;
  name?: string;
  efforts?: string[];
  default?: boolean;
}

export interface LocalAgentDriver {
  readonly providerInstanceId: LocalAgentProviderInstanceId;
  readonly provider: LocalAgentDriverKind;
  readonly readOnlyConcurrency?: boolean;
  readonly persistentProfileInstructions?: boolean;
  readonly reportsWorkLifecycle?: boolean;
  readonly runtimePolicy: LocalAgentRuntimePolicy;
  readonly capabilities: LocalAgentCapabilities;
  createRuntime(context: LocalAgentRuntimeContext): Promise<Result<LocalAgentRuntime, AgentProviderError>>;
  /** Starts the harness just long enough to ask which models it offers in `workspaceRoot`. */
  listModels?(workspaceRoot: string): Promise<Result<LocalAgentModel[], AgentProviderError>>;
}
