import { createHash } from "node:crypto";
import { memoryOrganizerOutputReservation, type FastDecisionQuestion, type HarnessFastDecisionPurposeStatus, type HarnessFastDecisionResult } from "@varin/protocol";
import type { Knowledge, MemoryOrganization, MemoryParagraph } from "../knowledge/store.js";
import { MemoryInferenceError, type MemoryInference, type MemoryInferenceBinding, type MemoryWork } from "./memory-inference.js";
import { memoryExpected } from "./memory-revision.js";
import { ORGANIZE_MEMORY, ORGANIZE_WITH_FORGETTING, ORGANIZE_WITH_RELATIONS } from "./organization-prompt.js";
import { parseOrganization, relatedGroups, type OrganizationResult, type Relation, type Statement } from "./organization-result.js";

export type ParagraphMessage = { id: string; role: string; text: string };
export type DestinationScope = MemoryOrganization["scope"];
export type ParagraphInput = {
  paragraph: MemoryParagraph;
  messages: ParagraphMessage[];
  rows: Knowledge[];
  destinations: DestinationScope[];
  forgotten?: string[];
  pairs: Array<[number, number]>;
};
type Decision = HarnessFastDecisionPurposeStatus | null;
type Recipe = { kind: "paragraph-organization"; binding: MemoryInferenceBinding; decisionStatus: Decision; input: ParagraphInput };
type ReviewRecipe = { kind: "paragraph-verification"; binding: MemoryInferenceBinding; decisionStatus: Decision;
  questions: FastDecisionQuestion[]; duplicates: Array<{ index: number; rows: Knowledge[] }> };
type Proposal = Statement & { scope: DestinationScope; previous: number[] };
const relations = ["holds", "revise", "overturned"] as const;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const verifyKey = (key: string) => `${key}:verify`;

// An estimate of tokens, including punctuation and non-Latin text, with room for
// provider framing reserved separately below. No byte length is used as a token count.
export function memoryTokens(text: string): number {
  let count = 0;
  for (const match of text.matchAll(/[A-Za-z0-9_]+|\s+|./gu)) {
    const run = match[0];
    count += /^[A-Za-z0-9_]/.test(run) ? Math.ceil(run.length / 3) : /^\s/.test(run) ? Math.ceil(run.length / 6) : 1;
  }
  return count;
}
export function paragraphCapacity(binding: MemoryInferenceBinding, decision: Decision) {
  const window = binding.configuration.contextWindowTokens ?? 8192;
  const decisionWindow = decision?.status === "ready"
    ? Math.min(decision.binding.contextWindowTokens ?? window, decision.binding.perQuestionContextWindowTokens ?? window) : window;
  const capacity = Math.min(window, decisionWindow);
  const output = Math.min(Math.floor(capacity / (decision?.status === "ready" ? 5 : 3)),
    memoryOrganizerOutputReservation(capacity, binding.configuration.maxOutputTokens ?? 0));
  const generation = window - output - memoryTokens(ORGANIZE_MEMORY + ORGANIZE_WITH_RELATIONS) - 128;
  if (decision?.status !== "ready") return { evidence: generation, output };
  // Verification carries the full evidence, working set, proposed text and question framing.
  return { evidence: Math.min(generation, decisionWindow - output * 2 - 256), output };
}

export async function findParagraphWork(inference: MemoryInference, scopeId: string, identity: unknown) {
  const id = "paragraph:v2:" + digest([scopeId, identity]);
  let ordinal = 0;
  let key = `${id}:${ordinal}`;
  let work = await inference.find<Recipe>(key);
  const rejected: string[] = [];
  while (work?.consumerFailed) {
    rejected.push(work.workId);
    key = `${id}:${++ordinal}`;
    work = await inference.find<Recipe>(key);
  }
  return { key, work, attempts: ordinal, rejected };
}

export async function finishParagraphWork(inference: MemoryInference, workId: string) {
  if (!workId.startsWith("memory-work:")) return;
  const key = workId.slice("memory-work:".length);
  // The combined stage is only found on work frozen by the previous organizer.
  const stages = [key, verifyKey(key), ...(!key.startsWith("paragraph:v2:") ? [`${key}:combined`] : [])];
  for (const id of stages) {
    const work = await inference.find(id);
    if (work && !work.consumerFailed) {
      if (!work.consumed) await inference.finish(work);
      if (work.recipe) await inference.release(work.workId, false);
    }
  }
}

function encode(questions: FastDecisionQuestion[], result: Pick<HarnessFastDecisionResult, "answers">) {
  const answers = new Map(result.answers.map(answer => [answer.id, answer]));
  const values: number[] = [];
  for (const question of questions) {
    const answer = answers.get(question.id);
    if (answer?.kind === "judge" && question.kind === "judge") values.push(answer.value >= 0.5 ? 2 : 1);
    else if (answer?.kind === "choose" && question.kind === "choose") {
      const index = question.options.findIndex(option => option.id === answer.choice);
      if (index < 0 && !(question.allowNone && answer.choice === null)) return [];
      values.push(index < 0 ? question.options.length + 1 : index + 1);
    } else return [];
  }
  return values;
}

export async function organizeParagraph(inference: MemoryInference, options: {
  scopeId: string;
  key: string;
  work?: MemoryWork<Recipe> | null;
  plan: ParagraphInput;
  binding: MemoryInferenceBinding;
  decision: Decision;
  signal?: AbortSignal;
  findDuplicates(text: string, scope: DestinationScope): Promise<Knowledge[]>;
}) {
  const { scopeId, key, signal } = options;
  let work = options.work ?? await inference.admit<Recipe>({ key, scopeId, mode: "automatic", spans: [],
    recipe: { kind: "paragraph-organization", binding: options.binding, decisionStatus: options.decision, input: options.plan } });
  const { input, decisionStatus, binding } = work.recipe;
  const { paragraph, messages, rows, pairs, destinations, forgotten } = input;
  // Aliases are local to this frozen work. Two physical stores can use the same ID.
  const byId = new Map(rows.map((row, index) => [index + 1, row]));
  const understanding = [...byId].map(([id, row]) => ({ id, owner: row.scope, text: row.content, trigger: row.trigger }));
  const conversation = messages.map(({ role, text }) => ({ role, text }));
  const materials = [{ id: "conversation", text: JSON.stringify(conversation) },
    ...understanding.map(row => ({ id: String(row.id), label: row.owner, text: row.text }))];
  const questions: FastDecisionQuestion[] = [...byId.keys()].map(id => ({
    id: `relation-${id}`, kind: "choose", options: relations.map(id => ({ id })),
    instructions: `How does the original conversation relate to understanding ${id}? It still holds, it needs revision, or the conversation shows it no longer holds.`,
  }));
  for (const [left, right] of pairs) questions.push({ id: `same-${left}-${right}`, kind: "judge",
    instructions: `Do understandings ${left} and ${right} say the same thing about the same people or circumstances?` });

  let decision: MemoryOrganization["decision"] = decisionStatus?.status === "ready" ? "ready" :
    decisionStatus?.status === "disabled" || decisionStatus?.status === "unconfigured" ? decisionStatus.status : "failed";
  // Automatic work must freeze its classification before native generation.
  // An unavailable advisory model has an explicit no-classification stage.
  work = decision === "ready" && questions.length
    ? await inference.decide(work, { purpose: "memory-organization", goal: "Compare each understanding to the original conversation.", materials, questions },
      decisionStatus, result => encode(questions, result))
    : await inference.noDecision(work);
  let labels: Map<number, Relation> | undefined;
  if (decision === "ready" && work.decision?.length === questions.length) {
    labels = new Map([...byId.keys()].map((id, index) => [id, relations[work.decision![index]! - 1]!]));
    for (const [[left, right], index] of pairs.map((pair, index) => [pair, index] as const)) {
      if (work.decision![rows.length + index] !== 2) continue;
      const a = labels.get(left);
      const b = labels.get(right);
      if (a === "overturned" || b === "overturned" || a?.startsWith("same:") || b?.startsWith("same:")) continue;
      if (a === "revise") labels.set(right, `same:${left}`);
      else labels.set(left, `same:${right}`);
    }
  } else if (decision === "ready") decision = "failed";
  const groups = labels ? relatedGroups(labels) : [];
  const prompt = JSON.stringify({ understanding, conversation, ...(forgotten?.length ? { forgotten } : {}), ...(labels ? {
    revise: [...labels].flatMap(([id, label]) => label === "revise" && !groups.some(group => group.includes(id)) ? [id] : []),
    merge: groups,
  } : {}) });
  const editing = "Each existing understanding keeps its current owner. Merge only understandings with the same owner. New understandings must come from the original conversation.";
  const generated = await inference.generate(work, [!labels ? ORGANIZE_WITH_RELATIONS : "", ORGANIZE_MEMORY, forgotten?.length ? ORGANIZE_WITH_FORGETTING : "", editing].filter(Boolean).join("\n"), prompt, signal)
    .catch(async error => {
      if (!(error instanceof MemoryInferenceError) || error.code !== "memory-work-invalid-output") throw error;
      if (messages.length > 1 || rows.length) {
        await inference.reject(work);
        throw error;
      }
      // A single original with no editable rows cannot be split further at
      // the HistoryItem boundary. Settle this original with a visible rejection.
      return null;
    });
  const generatedWork = generated?.work ?? work;
  let result: OrganizationResult;
  try {
    result = generated ? parseOrganization(generated.text, [...byId.keys()], labels)
      : { labels: new Map(), revised: [], merged: [], new: [], rejected: 1 };
  } catch (error) { await inference.reject(generatedWork); throw error; }

  const proposals: Proposal[] = result.revised.map(row => ({ ...row, scope: byId.get(row.id)!.scope as DestinationScope, previous: [row.id] }));
  let rejected = result.rejected;
  for (const row of result.merged) {
    const owner = byId.get(row.ids[0]!)!.scope as DestinationScope;
    if (row.ids.some(id => byId.get(id)!.scope !== owner)) { rejected++; continue; }
    proposals.push({ ...row, scope: owner, previous: row.ids });
  }
  for (const row of result.new) {
    if (destinations.includes(row.owner)) proposals.push({ ...row, scope: row.owner, previous: [] });
    if (destinations.includes("session")) proposals.push({ ...row, scope: "session", previous: [] });
  }
  const overturned = [...result.labels].flatMap(([id, label]) => label === "overturned" ? [id] : []);
  const userChanges = [...new Set([...overturned, ...proposals.flatMap(proposal => proposal.previous)])]
    .filter(id => byId.get(id)?.memory?.origin === "user");
  const valid = new Map<string, number>();
  const duplicateProposals = new Set<number>();
  const reconsider: Array<{ scope: DestinationScope; id: number }> = [];
  const equivalent = new Map<string, number>();
  const verificationIndex = proposals.map((proposal, index) => {
    const key = JSON.stringify([proposal.previous, proposal.text, proposal.trigger]);
    const first = equivalent.get(key);
    if (first !== undefined) return first;
    equivalent.set(key, index);
    return index;
  });
  if (decision === "ready" && (proposals.length || userChanges.length)) {
    const existing = await inference.find<ReviewRecipe>(verifyKey(key));
    const duplicateLimit = decisionStatus?.status === "ready" ? (decisionStatus.binding.maxChoiceOptions ?? 6) - 1 : 5;
    const necessary: FastDecisionQuestion[] = [
      ...proposals.flatMap((row, index): FastDecisionQuestion[] => verificationIndex[index] !== index ? [] : [
        { id: `durable-${index}`, kind: "judge", instructions: row.previous.length
          ? `Does proposal ${index} keep what the original conversation leaves intact in ${row.previous.join(", ")}?`
          : `Would proposal ${index} still be true and useful in an unrelated conversation?` },
        { id: `supported-${index}`, kind: "judge", instructions: row.previous.length
          ? `Is every part of proposal ${index} supported by its predecessors or the original conversation?`
          : `Does the original conversation support proposal ${index}?` },
      ]),
      ...userChanges.map((id): FastDecisionQuestion => ({ id: `user-${id}`, kind: "judge",
        instructions: `Do the user's own words in this passage overturn or change understanding ${id}?` })),
    ];
    const verificationMaterials = [...materials, ...proposals.flatMap((row, index) =>
      verificationIndex[index] === index ? [{ id: `proposal-${index}`, text: row.text }] : [])];
    const capacity = paragraphCapacity(binding, decisionStatus);
    let room = capacity.evidence + capacity.output - memoryTokens(JSON.stringify([verificationMaterials, necessary]));
    const duplicates = existing?.recipe.duplicates ?? (await Promise.all(proposals.flatMap((proposal, index) =>
      proposal.previous.length || room <= 0 ? [] : [options.findDuplicates(proposal.text, proposal.scope).then(rows => ({ index, rows }))])))
      .flatMap(({ index, rows }) => {
        const candidates: Knowledge[] = [];
        room -= 36;
        for (const row of rows.slice(0, duplicateLimit)) {
          const cost = memoryTokens(row.content) + 8;
          if (cost > room) continue;
          room -= cost;
          candidates.push(row);
        }
        return candidates.length ? [{ index, rows: candidates }] : [];
      });
    const checks: FastDecisionQuestion[] = [...necessary,
      ...duplicates.map(({ index, rows }): FastDecisionQuestion => ({ id: `duplicate-${index}`, kind: "choose", allowNone: true,
        instructions: `Which existing understanding says the same thing as proposal ${index}?`,
        options: rows.map((row, option) => ({ id: String(option), detail: row.content })) })),
    ];
    const verify = existing ?? await inference.admit<ReviewRecipe>({ key: verifyKey(key), scopeId, mode: "automatic", spans: [],
      recipe: { kind: "paragraph-verification", binding, decisionStatus, questions: checks, duplicates } });
    const checked = await inference.decide(verify, { purpose: "memory-organization", goal: "Verify proposed understandings against the original conversation.",
      materials: verificationMaterials, questions: verify.recipe.questions },
    decisionStatus, answer => encode(verify.recipe.questions, answer));
    if (checked.decision?.length === verify.recipe.questions.length) {
      verify.recipe.questions.forEach((question, index) => valid.set(question.id, checked.decision![index]!));
      for (const { index, rows } of duplicates) {
        const duplicate = rows[(valid.get(`duplicate-${index}`) ?? 0) - 1];
        const original = verificationIndex[index];
        if (duplicate && valid.get(`durable-${original}`) === 2 && valid.get(`supported-${original}`) === 2) {
          duplicateProposals.add(index);
          reconsider.push({ scope: duplicate.scope as DestinationScope, id: duplicate.id });
        }
      }
    } else decision = "failed";
  }
  const protectedIds = new Set(userChanges.filter(id => valid.get(`user-${id}`) !== 2));
  const conflicts = [...protectedIds].map(id => ({ id, proposal: proposals.find(row => row.previous.includes(id)) }));
  const changes = new Map<DestinationScope, MemoryOrganization>();
  for (const scope of destinations) {
    const belongs = (id: number) => byId.get(id)?.scope === scope;
    const ownConflicts = conflicts.filter(row => belongs(row.id)).map(({ id, proposal }) => ({
      id: byId.get(id)!.id, ...(proposal ? { proposal: { text: proposal.text, trigger: proposal.trigger } } : {}),
    }));
    const outputs = proposals.flatMap((row, index) => {
      if (row.scope !== scope) return [];
      if (row.previous.some(id => protectedIds.has(id)) || duplicateProposals.has(index)
        || valid.size && (valid.get(`durable-${verificationIndex[index]}`) !== 2 || valid.get(`supported-${verificationIndex[index]}`) !== 2)) {
        rejected++;
        return [];
      }
      return [{ text: row.text, trigger: row.trigger, previous: row.previous.map(id => byId.get(id)!.id) }];
    });
    changes.set(scope, { scope, paragraph, decision, rejected: 0, outputs,
      ...(scope === "session" && destinations.some(owner => owner !== "session") ? { sharedEvidence: true } : {}),
      inputs: rows.filter(row => row.scope === scope).map(row => ({ id: row.id, expected: memoryExpected(row) })),
      archived: overturned.filter(id => belongs(id) && !protectedIds.has(id)).map(id => byId.get(id)!.id),
      conflicts: ownConflicts.map(row => row.id), pendingConflicts: ownConflicts });
  }
  const first = changes.values().next().value;
  if (first) first.rejected = rejected;
  return { workId: generatedWork.workId, changes, reconsider };
}
