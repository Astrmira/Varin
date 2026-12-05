import { createHash } from "node:crypto";
import type { FastDecisionQuestion, HarnessFastDecisionResult, ModelSelection } from "@varin/protocol";
import { KnowledgeMutationError, type Knowledge, type KnowledgeStore, type MemoryOrganization, type MemoryParagraph } from "../knowledge/store.js";
import type { MemoryInferenceBinding, createMemoryInference } from "./memory-inference.js";
import { memoryExpected } from "./memory-maintenance-state.js";
import { ORGANIZE_MEMORY, ORGANIZE_WITH_RELATIONS } from "./organization-prompt.js";
import { parseOrganization, relatedGroups, type OrganizationResult, type Relation, type Statement } from "./organization-result.js";

export type ParagraphMessage = { id: string; role: string; text: string };
export interface ParagraphOrganizationInput {
  scopeId: string;
  scope: MemoryOrganization["scope"];
  paragraph: MemoryParagraph;
  messages: ParagraphMessage[];
  rows: Knowledge[];
  pairs?: Array<[number, number]>;
  selection: ModelSelection;
  store: KnowledgeStore;
  cursor?: MemoryOrganization["cursor"];
  allowed?: () => Promise<boolean>;
  findDuplicates?: (text: string) => Promise<Knowledge[]>;
}
type Decision = Awaited<ReturnType<ReturnType<typeof createMemoryInference>["describeDecision"]>>;
type Recipe = { kind: "paragraph-organization"; binding: MemoryInferenceBinding; decisionStatus: Decision | null;
  input: Omit<ParagraphOrganizationInput, "store" | "allowed" | "selection" | "findDuplicates"> };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const rowText = (row: Knowledge) => ({ id: row.id, text: row.content, trigger: row.trigger });
const choiceNames = ["holds", "revise", "overturned"] as const;
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });
function evidenceFragments(message: ParagraphMessage, bytes: number): string[] {
  const overhead = Buffer.byteLength(JSON.stringify({ role: message.role, text: "" }), "utf8");
  if (bytes <= overhead) return [];
  const fragments: string[] = [];
  let text = "";
  let size = overhead;
  for (const character of message.text) {
    const length = Buffer.byteLength(JSON.stringify(character), "utf8") - 2;
    if (size + length > bytes && text) {
      fragments.push(text);
      text = "";
      size = overhead;
    }
    if (size + length > bytes) continue;
    text += character;
    size += length;
  }
  if (text) fragments.push(text);
  return fragments;
}
const relevantEvidence = (messages: ParagraphMessage[], text: string, bytes: number, role?: string) => {
  const terms = [...new Set([...wordSegmenter.segment(text.toLowerCase())].filter(token => token.isWordLike).map(token => token.segment))];
  const choices = messages.flatMap((message, index) => {
    if (role && message.role !== role) return [];
    const { role: source, text } = message;
    const passages = Buffer.byteLength(JSON.stringify({ role: source, text }), "utf8") <= bytes ? [text] : evidenceFragments(message, bytes);
    return passages.map(text => {
      const value = text.toLowerCase();
      return { message: { role: source, text }, index, matches: terms.reduce((count, term) => count + Number(value.includes(term)), 0) };
    });
  }).sort((left, right) => right.matches - left.matches || right.index - left.index);
  const selected: typeof choices = [];
  for (const row of choices) {
    const size = Buffer.byteLength(JSON.stringify(row.message), "utf8");
    if (size > bytes) continue;
    selected.push(row);
    bytes -= size;
  }
  return selected.sort((left, right) => left.index - right.index).map(({ message }) => message);
};
const stateOf = (status: Decision | null): MemoryOrganization["decision"] =>
  status?.status === "ready" ? "ready" : status?.status === "disabled" ? "disabled"
    : status?.status === "unconfigured" ? "unconfigured" : "failed";

function encodeAnswers(questions: FastDecisionQuestion[], result: Pick<HarnessFastDecisionResult, "answers">): number[] {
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

export async function organizeParagraph(inference: ReturnType<typeof createMemoryInference>, input: ParagraphOrganizationInput) {
  const { store, selection, allowed, findDuplicates, ...candidate } = input;
  const { paragraph, scope, scopeId } = candidate;
  const key = "paragraph:" + hash([scopeId, scope, paragraph,
    candidate.cursor ?? candidate.rows.map(row => [row.id, row.memory?.reviewedAt])]);
  let ordinal = 0;
  let attempt = key + ":" + ordinal;
  let usable = await inference.find<Recipe>(attempt);
  while (usable?.consumerFailed) {
    attempt = key + ":" + ++ordinal;
    usable = await inference.find<Recipe>(attempt);
  }
  const binding = usable?.recipe.binding ?? await inference.bind(selection);
  const decisionStatus = usable ? usable.recipe.decisionStatus : await inference.describeDecision().catch(() => null);
  let work = usable ?? await inference.admit<Recipe>({
    key: attempt, scopeId, mode: "automatic", spans: [],
    recipe: { kind: "paragraph-organization", binding, decisionStatus, input: candidate },
  });
  const frozen = work.recipe.input;
  const rows = frozen.rows;
  const evidence = frozen.messages.map(({ role, text }) => ({ role, text }));
  const understanding = rows.map(rowText);
  const materials = [{ id: "conversation", text: JSON.stringify(evidence) }, ...understanding.map(row => ({
    id: String(row.id), text: row.text,
  }))];
  const questions: FastDecisionQuestion[] = rows.map(row => ({
    id: `relation-${row.id}`, kind: "choose", options: choiceNames.map(id => ({ id })),
    instructions: `How does the original conversation relate to understanding ${row.id}? It still holds, it needs revision, or the conversation shows it no longer holds.`,
  }));
  const pairs = frozen.pairs ?? [];
  for (const [left, right] of pairs) questions.push({
    id: `same-${left}-${right}`, kind: "judge",
    instructions: `Do understandings ${left} and ${right} say the same thing about the same people or circumstances?`,
  });
  const relationWork = await inference.decide(work, {
    purpose: "memory-organization", goal: "Compare each understanding to this original conversation.", materials, questions,
  }, decisionStatus, result => encodeAnswers(questions, result));
  work = relationWork;
  let decision = stateOf(decisionStatus);
  let labels: Map<number, Relation> | undefined;
  if (decision === "ready") {
    if (relationWork.decision?.length === questions.length) {
      labels = new Map(rows.map((row, index) => [row.id, choiceNames[relationWork.decision![index]! - 1]!]));
      const root = (id: number) => {
        let relation = labels?.get(id);
        while (relation?.startsWith("same:")) {
          id = Number(relation.slice(5));
          relation = labels?.get(id);
        }
        return id;
      };
      for (const [index, pair] of pairs.entries()) {
        if (relationWork.decision[rows.length + index] !== 2) continue;
        const [left, right] = pair.map(root) as [number, number];
        if (left === right || labels.get(left) === "overturned" || labels.get(right) === "overturned") continue;
        if (labels.get(right) === "revise") labels.set(left, `same:${right}`);
        else labels.set(right, `same:${left}`);
      }
    } else decision = "failed";
  }
  const generate = (relations: Map<number, Relation> | undefined) => inference.generate(work,
    relations ? ORGANIZE_MEMORY : ORGANIZE_WITH_RELATIONS + "\n" + ORGANIZE_MEMORY,
    JSON.stringify({ understanding, ...(relations ? {
      revise: rows.filter(row => relations.get(row.id) === "revise" && !relatedGroups(relations).some(group => group.includes(row.id))).map(row => row.id),
      merge: relatedGroups(relations),
    } : {}), conversation: evidence }));
  const generation = await generate(labels);
  let result: OrganizationResult;
  try { result = parseOrganization(generation.text, rows.map(row => row.id), labels); }
  catch (error) { await inference.reject(generation.work); throw error; }

  const proposals = (draft: OrganizationResult) => [
    ...draft.revised.map(row => ({ ...row, previous: [row.id] })),
    ...draft.merged.map(row => ({ ...row, previous: row.ids })),
    ...draft.new.filter(row => scope === "session" || row.owner === scope).map(row => ({ ...row, previous: [] as number[] })),
  ];
  let proposed = proposals(result);
  const byId = new Map(rows.map(row => [row.id, row]));
  const overturned = (draft: OrganizationResult) => [...draft.labels].filter(([, relation]) => relation === "overturned").map(([id]) => id);
  const userEdits = () => new Set([...overturned(result), ...proposed.flatMap(output => output.previous)]
    .filter(id => byId.get(id)?.memory?.origin === "user"));
  const userChanges = userEdits();
  const outputChecks = proposed.map((output, index): FastDecisionQuestion[] => {
    const name = `proposal ${index}`;
    return output.previous.length ? [
      { id: `preserves-${index}`, kind: "judge",
        instructions: `Does ${name} keep the information from understanding ${output.previous.join(", ")} that this conversation leaves intact?` },
      { id: `supported-${index}`, kind: "judge",
        instructions: `Is every part of ${name} supported by its previous understandings or the original conversation?` },
    ] : [
      { id: `durable-${index}`, kind: "judge", instructions: `Would ${name} still be true and useful in an unrelated conversation?` },
      { id: `supported-${index}`, kind: "judge", instructions: `Does the original conversation support ${name}?` },
    ];
  });
  const checks: FastDecisionQuestion[] = [
    ...outputChecks.flat(),
    ...[...userChanges].map((id): FastDecisionQuestion => ({
      id: `user-${id}`, kind: "judge",
      instructions: `Do the user's own words in this passage overturn or change understanding ${id}?`,
    })),
  ];
  let verify;
  let fallbackWork;
  let answers: number[] | undefined;
  const reconsider = new Map<number, number>();
  if (decision === "ready" && checks.length) {
    type Verification = { binding: MemoryInferenceBinding; input: typeof frozen; decisionStatus: Decision | null; questions: FastDecisionQuestion[];
      duplicates: Array<{ index: number; rows: Knowledge[] }> };
    const prior = await inference.find<Verification>(attempt + ":verify");
    const duplicateQueries = () => proposed.flatMap((output, index) =>
      output.previous.length || !findDuplicates ? [] : [findDuplicates(output.text).then(rows => ({ index, rows }))]);
    const availableChoices = decisionStatus?.status === "ready" ? decisionStatus.binding.maxChoiceOptions : undefined;
    const duplicates = prior?.recipe.duplicates ?? (await Promise.all(duplicateQueries())).map(entry => ({
      ...entry, rows: availableChoices === undefined ? entry.rows : entry.rows.slice(0, Math.max(0, availableChoices - 1)),
    }));
    const questions: FastDecisionQuestion[] = [...checks, ...duplicates.filter(entry => entry.rows.length).map(({ index, rows }): FastDecisionQuestion => ({
      id: `duplicate-${index}`, kind: "choose", allowNone: true,
      instructions: `Which existing understanding is about exactly the same thing as proposal ${index}?`,
      options: rows.map(row => ({ id: String(row.id), detail: row.content })),
    }))];
    verify = await inference.admit({ key: attempt + ":verify", scopeId, mode: "automatic", spans: [],
      recipe: { kind: "paragraph-verification", binding, decisionStatus, input: frozen, questions, duplicates } });
    const examples = [...materials, ...proposed.map((output, index) => ({ id: `output-${index}`, text: output.text }))];
    const window = decisionStatus?.status === "ready"
      ? decisionStatus.binding.perQuestionContextWindowTokens ?? decisionStatus.binding.contextWindowTokens : undefined;
    const limitEvidence = window !== undefined && Buffer.byteLength(JSON.stringify(examples), "utf8") > window;
    const selectedQuestions = limitEvidence ? questions.map(question => {
      const user = question.id.startsWith("user-");
      const index = Number(question.id.slice(question.id.lastIndexOf("-") + 1));
      const statement = user ? byId.get(index)?.content ?? "" : proposed[index]?.text ?? "";
      const previous = user ? [] : proposed[index]?.previous.map(id => byId.get(id)?.content ?? "") ?? [];
      const context = { instruction: question.instructions, statement, previous };
      return { ...question, instructions: { ...context,
        original: relevantEvidence(frozen.messages, [statement, ...previous].join("\n"),
          Math.max(0, Math.floor(window * 0.75) - Buffer.byteLength(JSON.stringify(context), "utf8")), user ? "user" : undefined),
      } };
    }) : questions;
    verify = await inference.decide(verify, {
      purpose: "memory-organization", goal: "Verify the proposed understandings against their evidence.",
      materials: limitEvidence ? [] : examples, questions: selectedQuestions,
    }, decisionStatus, output => encodeAnswers(questions, output));
    if (verify.decision?.length === questions.length) {
      answers = verify.decision;
      for (const [offset, entry] of duplicates.filter(entry => entry.rows.length).entries()) {
        const target = entry.rows[answers[checks.length + offset]! - 1];
        if (target && answers[entry.index * 2] === 2 && answers[entry.index * 2 + 1] === 2) reconsider.set(entry.index, target.id);
      }
    }
    else {
      decision = "failed";
      const recipe = { kind: "paragraph-organization", binding, decisionStatus: null, input: frozen };
      let combined = await inference.admit({ key: attempt + ":combined", scopeId, mode: "automatic", spans: [], recipe });
      combined = await inference.decide(combined, { purpose: "memory-organization", goal: "Classify and write in one pass", materials: [], questions: [] }, null);
      const generated = await inference.generate(combined, ORGANIZE_WITH_RELATIONS + "\n" + ORGANIZE_MEMORY,
        JSON.stringify({ understanding, conversation: evidence }));
      fallbackWork = generated.work;
      try { result = parseOrganization(generated.text, rows.map(row => row.id)); }
      catch (error) {
        await inference.reject(generated.work);
        await inference.finish(verify);
        await inference.reject(generation.work);
        throw error;
      }
      proposed = proposals(result);
    }
  }
  const conflicts = [...userEdits()].filter((_, index) => answers?.[proposed.length * 2 + index] !== 2);
  const allowedChange = (id: number) => !conflicts.includes(id);
  const outputs = proposed.flatMap((output, index): Array<Statement & { previous: number[] }> =>
    (answers && (answers[index * 2] !== 2 || answers[index * 2 + 1] !== 2)) || reconsider.has(index) || output.previous.some(id => !allowedChange(id)) ? []
      : [{ text: output.text, trigger: output.trigger, previous: output.previous }]);
  const changes: MemoryOrganization = {
    scope, paragraph, ...(frozen.cursor ? { cursor: frozen.cursor } : {}),
    inputs: rows.map(row => ({ id: row.id, expected: memoryExpected(row) })),
    reviewed: rows.filter(row => result.labels.get(row.id) === "holds").map(row => row.id),
    archived: overturned(result).filter(allowedChange), conflicts, outputs, reconsider: [...new Set(reconsider.values())],
    rejected: proposed.length - outputs.length, decision,
  };
  const origin = { id: generation.work.workId, intent: JSON.stringify(changes) };
  let record;
  try {
    if (allowed && !await allowed()) throw new KnowledgeMutationError("conflict", "The memory scope or original evidence changed during organization");
    record = await store.organizeMemory(changes, origin);
  }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "conflict") {
      if (verify) await inference.finish(verify);
      if (fallbackWork) await inference.finish(fallbackWork);
      await inference.reject(generation.work);
    }
    throw error;
  }
  for (const stage of [verify, fallbackWork, generation.work]) {
    if (!stage) continue;
    await inference.finish<unknown>(stage);
    await inference.release(stage.workId, false);
  }
  return record;
}
