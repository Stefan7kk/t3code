import { ADAPTIVE_SELECTION, ProviderInstanceId } from "@t3tools/contracts";
import { applyRoutingProfile } from "@t3tools/provider-core/server/adaptiveProfiles";
import { compileClaudeModelSelection } from "../claudeModelOptions.ts";
import { resolveAdaptiveTurn } from "../orchestration-v2/adaptiveRouting.ts";
import { describe, expect, it } from "@effect/vitest";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import {
  claudeAdaptiveAgents,
  claudeAdaptiveCapabilities,
  claudeAdaptiveDiffTool,
  claudeAdaptiveTurnFailed,
  claudeTestOutputFailed,
  withClaudeAdaptiveChoices,
} from "./claudeAdaptiveRouting.ts";

const reported = (family: string, major: number): ModelInfo => ({
  value: family,
  resolvedModel: `claude-${family}-${major}-0`,
  displayName: family,
  description: "",
  supportsEffort: true,
  supportedEffortLevels: ["low", "medium", "high"],
});
const runtimeModels = [reported("haiku", 90), reported("sonnet", 90), reported("opus", 90)];

describe("claudeAdaptiveTurnFailed", () => {
  it("lets the last test run decide and otherwise needs a loop or repeated tool errors", () => {
    expect(claudeAdaptiveTurnFailed(true, [])).toBe(true);
    expect(claudeAdaptiveTurnFailed(false, [3, 3])).toBe(false);
    expect(claudeAdaptiveTurnFailed(undefined, [3])).toBe(true);
    expect(claudeAdaptiveTurnFailed(undefined, [1, 1, 1, 1, 1])).toBe(true);
    expect(claudeAdaptiveTurnFailed(undefined, [2, 2])).toBeUndefined();
    expect(claudeAdaptiveTurnFailed(undefined, [])).toBeUndefined();
  });
});

describe("claudeTestOutputFailed", () => {
  it("reads failures from a piped test report and ignores clean runs", () => {
    expect(claudeTestOutputFailed("ℹ tests 1\nℹ pass 0\nℹ fail 1")).toBe(true);
    expect(claudeTestOutputFailed("2 failed, 5 passed")).toBe(true);
    expect(claudeTestOutputFailed("ℹ tests 3\nℹ pass 3\nℹ fail 0")).toBe(false);
    expect(claudeTestOutputFailed("")).toBe(false);
  });
});

describe("Claude Auto capabilities", () => {
  it("routes Performance architecture work to discovered Opus and honors manual effort", () => {
    const instanceId = ProviderInstanceId.make("claude");
    const capabilities = claudeAdaptiveCapabilities(instanceId, { models: [], runtimeModels });
    for (const effort of [ADAPTIVE_SELECTION, "medium"]) {
      const selection = applyRoutingProfile(
        { instanceId, model: ADAPTIVE_SELECTION, options: [{ id: "effort", value: effort }] },
        { profile: "performance", maxTier: "expert", tokenBudget: "unlimited" },
      );
      const decision = resolveAdaptiveTurn({
        selection,
        capabilities,
        text: "Design the authorization architecture",
        nowMs: 0,
      });
      if ("error" in decision) throw new Error(decision.error);
      expect(
        compileClaudeModelSelection(decision.selection, { models: [], runtimeModels }),
      ).toMatchObject({
        apiModelId: "claude-opus-90-0",
        effort: effort === ADAPTIVE_SELECTION ? "high" : effort,
      });
      expect(decision).toMatchObject({
        route: {
          requestedModel: "claude-opus-90-0",
          requestedEffort: effort === ADAPTIVE_SELECTION ? "high" : effort,
        },
      });
    }
  });

  it("uses native family aliases and runtime efforts for previously unknown versions", () => {
    const capabilities = claudeAdaptiveCapabilities(ProviderInstanceId.make("claude"), {
      models: [],
      runtimeModels,
    });
    expect(capabilities.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tier: "economy", reportedId: "claude-haiku-90-0" }),
        expect.objectContaining({ tier: "worker", reportedId: "claude-sonnet-90-0" }),
        expect.objectContaining({ tier: "expert", reportedId: "claude-opus-90-0" }),
      ]),
    );
    const agents = claudeAdaptiveAgents(capabilities, claudeAdaptiveDiffTool, true);
    expect(agents.audit).toMatchObject({
      model: "claude-sonnet-90-0",
      effort: "medium",
      tools: ["Read", "Glob", "Grep", claudeAdaptiveDiffTool],
    });
    expect(agents.map?.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(agents.architect).toMatchObject({ model: "claude-opus-90-0", effort: "high" });
    expect(claudeAdaptiveAgents(capabilities, undefined, false)).not.toHaveProperty("audit");
  });

  it("offers each Auto independently without changing the original model default or effort", () => {
    const models = withClaudeAdaptiveChoices(
      [
        {
          slug: "claude-sonnet-90-0",
          name: "Sonnet",
          isCustom: false,
          isDefault: true,
          capabilities: {
            optionDescriptors: [
              {
                id: "effort",
                type: "select",
                label: "Reasoning",
                options: [{ id: "high", label: "High", isDefault: true }],
              },
            ],
          },
        },
      ],
      runtimeModels,
    );
    expect(models[0]).toMatchObject({
      isDefault: true,
      capabilities: {
        optionDescriptors: [
          {
            options: [{ id: ADAPTIVE_SELECTION }, { id: "high", isDefault: true }],
          },
        ],
      },
    });
    expect(models[1]).toMatchObject({ slug: ADAPTIVE_SELECTION, supportsTextGeneration: false });
    expect(models[1]?.capabilities?.optionDescriptors?.[0]).toMatchObject({
      options: expect.arrayContaining([
        expect.objectContaining({ id: "default", isDefault: true }),
        expect.objectContaining({ id: ADAPTIVE_SELECTION }),
        expect.objectContaining({ id: "high" }),
      ]),
    });
  });
});
