import { optionalFields } from "./json-value.js";
import type { WireInput } from "./json-value.js";
import { createHash } from "node:crypto";
import * as z from "zod/v4";
import {
  defaultDriverForProviderId,
  isLegacyAcpDriverKind,
  LEGACY_ACP_DRIVER_KINDS,
  LOCAL_AGENT_DEFAULT_PROVIDER_IDS,
  LOCAL_AGENT_DRIVER_KINDS,
  type LocalAgentDriverKind,
  type LocalAgentProviderInstanceId,
} from "./local-agent-provider.js";

const environmentSchema = z.record(
  z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Invalid environment variable name"),
  z.string(),
);

const providerFields = {
  enabled: z.boolean(),
  model: z.string().trim().min(1).optional(),
  effort: z.string().trim().min(1).optional(),
  reasoningLimits: z.array(z.object({
    model: z.string().trim().regex(/^[a-z0-9][a-z0-9._-]*$/),
    maxEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]),
  }).strict()).max(32).optional(),
  writeMode: z.enum(["read_only", "allowed", "full_access"]).optional(),
  readOnlyDefaults: z.object({
    model: z.string().trim().min(1).optional(),
    effort: z.string().trim().min(1).optional(),
  }).strict().optional(),
  historyHandoff: z.enum(["disabled", "verified-unsupported"]).optional()
    .describe("Owner opt-in for a traced fresh-thread handoff only after Codex explicitly rejects paginated history resume."),
  env: environmentSchema.optional(),
};

const commandSchema = z.string()
  .regex(/\S/, "Command must contain a non-whitespace character")
  .trim()
  .min(1)
  .optional();

const acpConfigSchema = z.object({
  args: z.array(z.string()).optional(),
  flavor: z.enum(LEGACY_ACP_DRIVER_KINDS).optional(),
}).strict();

const inputDriverKinds = [...LOCAL_AGENT_DRIVER_KINDS, ...LEGACY_ACP_DRIVER_KINDS] as const;

const providerSchema = z.object({
  id: z.string().trim().min(1),
  driver: z.enum(inputDriverKinds).optional(),
  ...providerFields,
  command: commandSchema,
  windowsSandbox: z.literal("mxc").optional()
    .describe("Use Microsoft Execution Containers for this Codex provider on Windows. Turn permissions and managed policy still apply."),
  config: acpConfigSchema.optional(),
}).strict().superRefine((provider, context) => {
  const driver = provider.driver
    ? (isLegacyAcpDriverKind(provider.driver) ? "acp" : provider.driver)
    : defaultDriverForProviderId(provider.id);

  if (!driver) {
    context.addIssue({
      code: "custom",
      path: ["driver"],
      message: `Subagent provider instance ${provider.id} must declare a driver.`,
    });

    return;
  }

  if (driver !== "acp" && provider.config !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["config"],
      message: `${driver} does not support ACP config.`,
    });
  }

  if (driver !== "codex" && provider.windowsSandbox !== undefined) {
    context.addIssue({ code: "custom", path: ["windowsSandbox"], message: "Only Codex supports this Windows sandbox option." });
  }

  const flavor = provider.config?.flavor
    ?? (provider.driver && isLegacyAcpDriverKind(provider.driver) ? provider.driver : undefined)
    ?? (isLegacyAcpDriverKind(provider.id) ? provider.id : undefined);

  if (driver === "acp" && flavor && provider.config?.args !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["config", "args"],
      message: `${flavor} sets its own ACP arguments for each write mode; config.args applies only to generic ACP providers.`,
    });
  }

  if (driver === "acp" && !provider.command && !isLegacyAcpDriverKind(provider.id)) {
    context.addIssue({
      code: "custom",
      path: ["command"],
      message: `ACP provider instance ${provider.id} must declare a command.`,
    });
  }
});

export const subagentsConfigSchema = z.object({
  enabled: z.boolean(),
  instructions: z.enum(["on-demand", "preload"]).default("on-demand"),
  providers: z.array(providerSchema),
  maxConcurrentAgents: z.number().int().min(1).max(16).optional(),
  maxConcurrentReaders: z.number().int().min(1).max(8).optional(),
  queueWaitMs: z.number().int().min(0).max(900_000).optional(),
  maxNewSessionsPerWorkItem: z.number().int().min(1).max(16).optional(),
  sharedResources: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/)).max(16).optional(),
}).strict().superRefine((value, context) => {
  const seen = new Set<LocalAgentProviderInstanceId>();

  for (const [index, provider] of value.providers.entries()) {
    if (provider.reasoningLimits?.length && provider.id !== "codex") {
      context.addIssue({ code: "custom", path: ["providers", index, "reasoningLimits"],
        message: "Reasoning limits currently support only the Codex provider." });
    }
    if (provider.historyHandoff && provider.id !== "codex") {
      context.addIssue({ code: "custom", path: ["providers", index, "historyHandoff"],
        message: "History handoff currently supports only the Codex provider." });
    }
    if (seen.has(provider.id)) {
      context.addIssue({
        code: "custom",
        path: ["providers", index, "id"],
        message: `Duplicate subagent provider: ${provider.id}`,
      });
    }

    seen.add(provider.id);
  }
});

export const storedSubagentsConfigSchema = z.union([
  z.boolean(),
  subagentsConfigSchema,
]);

type ParsedSubagentProviderConfig = z.infer<typeof providerSchema>;

type ParsedSubagentsConfig = z.infer<typeof subagentsConfigSchema>;

export interface SubagentProviderConfig extends Omit<ParsedSubagentProviderConfig, "driver"> {
  driver: LocalAgentDriverKind;
}

export interface SubagentsConfig extends Omit<ParsedSubagentsConfig, "providers"> {
  providers: SubagentProviderConfig[];
}

export type StoredSubagentsConfig = z.infer<typeof storedSubagentsConfigSchema>;

export function resolveSubagentsConfig(config: ParsedSubagentsConfig): SubagentsConfig {
  return {
    ...config,
    providers: config.providers.map((provider) => {
      const driver = provider.driver
        ? (isLegacyAcpDriverKind(provider.driver) ? "acp" : provider.driver)
        : defaultDriverForProviderId(provider.id)!;

      // `driver: "cursor"` (or a built-in id) predates generic ACP; keep it as the ACP flavor.
      const flavor = provider.config?.flavor
        ?? (provider.driver && isLegacyAcpDriverKind(provider.driver) ? provider.driver : undefined)
        ?? (isLegacyAcpDriverKind(provider.id) ? provider.id : undefined);

      return {
        ...provider,
        driver,
        ...optionalFields(driver === "acp" && flavor ? { config: { ...provider.config, flavor } } : undefined),
      };
    }),
  };
}

/** Built-in ids (`cursor`, `copilot`, `grok`) imply their flavor even when a config object omits it. */
export function subagentAcpFlavor(
  provider: Pick<SubagentProviderConfig, "id" | "config">,
): typeof LEGACY_ACP_DRIVER_KINDS[number] | undefined {
  return provider.config?.flavor ?? (isLegacyAcpDriverKind(provider.id) ? provider.id : undefined);
}

/** The server's default: delegation is an explicit opt-in. */
export function disabledSubagentsConfig(): ParsedSubagentsConfig {
  return { enabled: false, instructions: "on-demand", providers: [] };
}

/**
 * Used by `devspace agents` when config has no `subagents` key: every built-in provider is on
 * and availability is checked when a target is used. The list is static so the daemon's config
 * revision does not change with PATH.
 */
export function implicitSubagentsConfig(): SubagentsConfig {
  return {
    enabled: true,
    instructions: "on-demand",
    providers: LOCAL_AGENT_DEFAULT_PROVIDER_IDS.map((id) => ({
      id,
      driver: defaultDriverForProviderId(id)!,
      enabled: true,
    })),
  };
}

export function parseSubagentsConfig(value: WireInput): SubagentsConfig {
  return resolveSubagentsConfig(subagentsConfigSchema.parse(value));
}

export function subagentProviderConfig(
  config: SubagentsConfig,
  providerInstanceId: LocalAgentProviderInstanceId,
): SubagentProviderConfig | undefined {
  return config.providers.find((entry) => entry.id === providerInstanceId);
}

export function isSubagentProviderEnabled(
  config: SubagentsConfig,
  providerInstanceId: LocalAgentProviderInstanceId,
): boolean {
  return config.enabled && subagentProviderConfig(config, providerInstanceId)?.enabled === true;
}

export function localAgentProviderEnvironment(
  config: SubagentsConfig,
  providerInstanceId: LocalAgentProviderInstanceId,
  inherited: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const providerConfig = subagentProviderConfig(config, providerInstanceId);
  const env = { ...inherited, ...providerConfig?.env };
  // process.env lookups are case-insensitive on Windows, but spreading copies
  // only the original key casing (commonly "Path"); consumers reading the
  // plain object's env.PATH then miss. Restore the canonical keys.
  const pathValue = environmentValueCaseInsensitive(inherited, "PATH");
  if (env.PATH === undefined && pathValue !== undefined) env.PATH = pathValue;
  const pathExtValue = environmentValueCaseInsensitive(inherited, "PATHEXT");
  if (env.PATHEXT === undefined && pathExtValue !== undefined) env.PATHEXT = pathExtValue;
  const commandVariable = providerConfig ? providerCommandVariable(providerConfig.driver) : undefined;
  const command = providerConfig?.command;

  if (commandVariable && command) env[commandVariable] = command;

  return env;
}

function environmentValueCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const found = Object.keys(env).find((entry) => entry.toUpperCase() === key);
  return found === undefined ? undefined : env[found];
}

export function localAgentProviderEnvironmentOverrides(
  config: SubagentsConfig,
  providerInstanceId: LocalAgentProviderInstanceId,
) {
  return { ...subagentProviderConfig(config, providerInstanceId)?.env };
}

export function providerCommandVariable(driver: LocalAgentDriverKind): string | undefined {
  switch (driver) {
    case "codex": return "CODEX_COMMAND";
    case "claude": return "CLAUDE_COMMAND";
    case "pi": return "PI_COMMAND";
    case "opencode": return "OPENCODE_COMMAND";
    case "acp":
      return undefined;
  }
}

export function localAgentProviderConfigRevision(config: SubagentsConfig): string {
  const providers = [...config.providers]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((provider) => ({
      id: provider.id,
      driver: provider.driver,
      enabled: provider.enabled,
      ...optionalFields(provider.model ? { model: provider.model } : undefined),
      ...optionalFields(provider.effort ? { effort: provider.effort } : undefined),
      ...optionalFields("command" in provider && provider.command ? { command: provider.command } : undefined),
      ...optionalFields(provider.env && Object.keys(provider.env).length > 0 ? {
            env: Object.fromEntries(
              Object.entries(provider.env).sort(([left], [right]) => left.localeCompare(right)),
            ),
          } : undefined),
      ...optionalFields(provider.config ? { config: provider.config } : undefined),
      writeMode: provider.writeMode,
      readOnlyDefaults: provider.readOnlyDefaults,
      reasoningLimits: provider.reasoningLimits,
      historyHandoff: provider.historyHandoff,
      windowsSandbox: provider.windowsSandbox,
    }));

  return createHash("sha256")
    .update(JSON.stringify({ enabled: config.enabled, providers, maxConcurrentAgents: config.maxConcurrentAgents,
      maxConcurrentReaders: config.maxConcurrentReaders, queueWaitMs: config.queueWaitMs,
      maxNewSessionsPerWorkItem: config.maxNewSessionsPerWorkItem, sharedResources: config.sharedResources }))
    .digest("hex");
}
