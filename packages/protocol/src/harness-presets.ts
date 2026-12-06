/**
 * Execution presets — named, fixed configurations a dispatch can opt into.
 *
 * Current contract: docs/collaboration.md.
 *
 * Dispatch is task-centered: `task` is the core input and `preset` is
 * optional. A normal dispatch runs on the caller's current model and its
 * authorized tool set; a preset freezes a declared tool list, prompt
 * fragment, and a model resolved from the user-configured slot or an
 * explicit inherit. Unconfigured presets are omitted from the catalog and
 * rejected — they never borrow the main model silently.
 *
 * The catalog is a pure static table with no host dependencies. Native
 * profile preparation uses it to freeze Thread configuration and reject
 * presets whose model slot is not configured.
 */

import type { HarnessModelRole, ModelSelection } from "./harness-settings.js";
import { resolveHarnessModelSlot, type HarnessModelBinding } from "./harness-model-slots.js";
import { customizeHarnessAgent, resolveAgentTools, type AgentRuntime, type HarnessCustomAgent, type HarnessAgentModelSettings } from "./harness-agents.js";
import type { WorkFocusId } from "./work-focus.js";

// ── Types ──────────────────────────────────────────────────────────

export type PresetId = "worker" | "verifier" | "retrieval" | "research_peer";

/** Projects the selected runtime's owning declarations; this is not a tool-name registry. */
export function agentPresetTools(capabilities: readonly { name: string; default_presets: readonly PresetId[] }[]): Record<PresetId, string[]> {
  return {
    worker: capabilities.filter(tool => tool.default_presets.includes("worker")).map(tool => tool.name),
    verifier: capabilities.filter(tool => tool.default_presets.includes("verifier")).map(tool => tool.name),
    retrieval: capabilities.filter(tool => tool.default_presets.includes("retrieval")).map(tool => tool.name),
    research_peer: capabilities.filter(tool => tool.default_presets.includes("research_peer")).map(tool => tool.name),
  };
}

export interface ExecutionPreset {
  external?: import('./harness-agents.js').HarnessExternalAgent;
  avatar?: import('./agent-runtime.generated.js').AgentAvatarId;
  id: string;
  slot?: HarnessModelRole;
  tools: string[];
  /** Included in the thread's initial task input. */
  systemPromptFragment: string;
  /** One clause describing the preset, used to build the team prompt. */
  teamDescription: string;
  name?: string;
  modelSettings?: HarnessAgentModelSettings;
  /** Empty or unset means shared across work focuses. */
  workFocus?: WorkFocusId[];
}

// ── Preset definitions ─────────────────────────────────────────────

export const EXECUTION_PRESETS: Readonly<Record<PresetId, Omit<ExecutionPreset, "tools"> & { id: PresetId; slot: HarnessModelRole }>> = {
  worker: {
    id: "worker", slot: "worker",
    name: "Worker",
    systemPromptFragment: "This part of the work is yours to carry out, not only to analyze. The requester expects it done, or taken as far as it can go, with whatever is still open named in your report.",
    teamDescription: "Independently carry delegated work forward in the context of the overall goal",
  },
  verifier: {
    id: "verifier", slot: "verifier", name: "验证 Agent",
    workFocus: ["code"],
    systemPromptFragment: "You are checking work you did not write. You see the task and the files, not the reasoning that produced them, and that distance is what lets you catch what the author missed. Look at how the change behaves together with the code around it, not only at the lines that changed. The requester acts on your report: give each problem you found with its evidence, and say which checks you ran and which you could not.",
    teamDescription: "Independently assess correctness, completeness, and design quality",
  },
  "retrieval": {
    id: "retrieval",
    slot: "retrievalAgent",
    name: "调研 Agent",
    systemPromptFragment: "Give a concise synthesis the requester can use, with precise source locations and enough context to understand each conclusion. Keep confirmed facts, inferences and open questions distinct.",
    teamDescription: "Investigate questions across relevant sources and synthesize findings",
  },
  research_peer: {
    id: "research_peer", slot: "researchPeer", name: "科研搭档",
    workFocus: ["research"],
    systemPromptFragment: "You work alongside the conversation that started you, on the part it handed over, and your findings return to it as a report. You are most useful when you bring what it lacks: a different line of inquiry, a check on its assumptions, or results it has not produced.",
    teamDescription: "Contribute an independent perspective and pursue the assigned research work",
  },
};

/** Preparation/discovery can retain unavailable choices without authorizing them. */
export interface PresetObservation {
  id: string;
  model: ModelSelection | null;
  modelSource: "inherit" | "selected";
  definition: ExecutionPreset;
  availability: "available" | "disabled" | "unconfigured" | "scope_unavailable" | "runtime_unconfigured";
}

/** Internal tool execution has its own model slot without becoming a team preset. */
export function observeQuickRetrieval(
  slots: Partial<Record<HarnessModelRole, HarnessModelBinding | null>>,
  mainModel: ModelSelection | null,
  tools: readonly string[],
): PresetObservation {
  const binding = slots.explore;
  const model = resolveHarnessModelSlot('explore', slots, mainModel);
  const definition = customizeHarnessAgent({ ...EXECUTION_PRESETS.retrieval,
    id: 'code_retrieval', slot: 'explore' as const, name: '快速检索',
    tools: tools.filter(name => !['code_retrieval', 'retrieval_control', 'dispatch'].includes(name)),
    systemPromptFragment: "Find what is needed to answer this question. Your answer goes back to the task that asked it: keep it focused, with precise source locations and enough surrounding context for that task to continue without searching again.",
  }, binding?.agent, 'agent');
  return { id: 'code_retrieval', definition, model,
    modelSource: binding?.providerId && binding.modelId ? 'selected' : 'inherit',
    availability: binding?.enabled === false ? 'disabled' : model ? 'available' : 'unconfigured' };
}

export function observePresets(
  slots: Partial<Record<HarnessModelRole, HarnessModelBinding | null>>,
  mainModel: ModelSelection | null,
  custom: Record<string, HarnessCustomAgent> = {},
  focus?: WorkFocusId,
  runtime: AgentRuntime = "agent",
  builtinTools?: Readonly<Record<PresetId, readonly string[]>>,
): PresetObservation[] {
  if (!builtinTools) throw new Error("Agent runtime preset defaults are unavailable");
  const observations: PresetObservation[] = [];
  for (const preset of Object.values(EXECUTION_PRESETS)) {
    const binding = slots[preset.slot];
    const model = resolveHarnessModelSlot(preset.slot, slots, mainModel);
    const definition = customizeHarnessAgent({ ...preset, tools: [...builtinTools[preset.id]] }, binding?.agent, runtime);
    if (definition.description !== undefined) definition.teamDescription = definition.description;
    observations.push({ id: preset.id, model, definition,
      modelSource: binding?.providerId && binding.modelId ? "selected" : "inherit",
      availability: binding?.enabled === false ? "disabled"
        : focus && definition.workFocus?.length && !definition.workFocus.includes(focus) ? "scope_unavailable"
          : definition.external || model ? "available" : "unconfigured" });
  }
  for (const [key, agent] of Object.entries(custom)) {
    const tools = resolveAgentTools(agent.tools, runtime);
    const model = agent.model ?? mainModel;
    const id = `custom:${key}`;
    observations.push({ id, model, modelSource: agent.model ? "selected" : "inherit",
      availability: !agent.enabled ? "disabled" : !agent.external && tools.source === "unconfigured" ? "runtime_unconfigured"
        : focus && agent.workFocus.length && !agent.workFocus.includes(focus) ? "scope_unavailable"
          : agent.external || model ? "available" : "unconfigured",
      definition: { id, tools: tools.names,
        ...(agent.external ? { external: agent.external } : {}),
        ...(agent.avatar ? { avatar: agent.avatar } : {}),
        systemPromptFragment: agent.instructions, teamDescription: `${agent.name}: ${agent.description}`,
        name: agent.name, workFocus: [...agent.workFocus], ...(agent.modelSettings ? { modelSettings: { ...agent.modelSettings } } : {}) } });
  }
  return observations;
}
