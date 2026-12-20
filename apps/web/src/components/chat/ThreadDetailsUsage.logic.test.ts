import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadUsageProviders,
  type ThreadUsageSubagent,
} from "./ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

function limitsAt(usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        windowDurationMins: 300,
        resetsAt: "2026-10-30T13:17:00.000Z",
      },
    ],
  };
}

const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};

function claudeInstance(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:8317",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own)],
    sources,
    now,
  );
  if (resolved?.kind !== "pool") return resolved;
  return {
    kind: resolved.kind,
    rows: resolved.windows.map((window) => ({
      label: window.label,
      left: window.remainingPercent,
      accounts: window.members.length,
      from: poolSources(window),
    })),
  };
}

describe("resolveThreadDetailsLimits", () => {
  it("pools only the accounts the hub routes the model to, even of another driver", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "c.json", driver: codex, models: ["gpt-5.6-sol"], limits: limitsAt(30) },
      ]),
    ];
    expect(shown(unsupported, sources, "gpt-5.6-sol[1m]")).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 70, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });
});

describe("resolveThreadUsageProviders", () => {
  const codexInstance = ProviderInstanceId.make("codex");
  const opencode = ProviderInstanceId.make("opencode");
  const worker = (overrides: Partial<ThreadUsageSubagent>): ThreadUsageSubagent => ({
    providerInstanceId: opencode,
    model: "kimi",
    ...overrides,
  });

  it("keeps only the thread's provider without worker sessions", () => {
    expect(resolveThreadUsageProviders(instanceId, "claude-opus-5-5", [])).toEqual([
      { providerInstanceId: instanceId, model: "claude-opus-5-5" },
    ]);
  });

  it("adds worker providers after the active one and ignores subagents on the same provider", () => {
    expect(
      resolveThreadUsageProviders(instanceId, "claude-opus-5-5", [
        { providerInstanceId: instanceId, model: "claude-opus-5-5" },
        {
          providerInstanceId: codexInstance,
          model: "gpt-5.6-sol",
          executedModel: "gpt-5.6-sol-fast",
        },
        worker({ model: null, modelSelection: { instanceId: opencode, model: "kimi-k3" } }),
      ]),
    ).toEqual([
      { providerInstanceId: instanceId, model: "claude-opus-5-5" },
      { providerInstanceId: codex, model: "gpt-5.6-sol-fast" },
      { providerInstanceId: opencode, model: "kimi-k3" },
    ]);
  });

  it("dedupes repeated worker providers and skips remote children", () => {
    expect(
      resolveThreadUsageProviders(instanceId, "claude-opus-5-5", [
        worker({ model: "kimi-a" }),
        worker({ model: "kimi-b" }),
        {
          providerInstanceId: codexInstance,
          model: "gpt-5.6-sol",
          remoteChild: {
            environmentId: EnvironmentId.make("linked"),
            threadId: ThreadId.make("child"),
            label: "Linked",
          },
        },
      ]),
    ).toEqual([
      { providerInstanceId: instanceId, model: "claude-opus-5-5" },
      { providerInstanceId: opencode, model: "kimi-a" },
    ]);
  });
});
