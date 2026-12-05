import { randomUUID } from "node:crypto";
import type { ModelSelection, FastDecisionQuestion } from "@varin/protocol";
import type { Knowledge } from "../knowledge/store.js";
import type { createMemoryInference } from "./memory-inference.js";
import type { ParagraphMessage } from "./organize-paragraph.js";

export async function locateForgottenMessages(input: {
  item: Knowledge;
  messages: ParagraphMessage[];
  scopeId: string;
  model: ModelSelection;
  inference: ReturnType<typeof createMemoryInference>;
}): Promise<string[]> {
  if (!input.messages.length) return [];
  const { item, inference, messages } = input;
  const decisionStatus = await inference.describeDecision().catch(() => null);
  const system = "The user wants the Bot to forget an understanding. Identify original messages that state that understanding, so the program can keep them out of future model requests. Return a JSON array of message IDs. Include only messages that actually communicate the understanding.";
  const prompt = JSON.stringify({ understanding: item.content, messages });
  let work = await inference.admit({ key: randomUUID(), scopeId: input.scopeId, mode: "selection", spans: [],
    recipe: { kind: "memory-forget", binding: await inference.bind(input.model), decisionStatus, system, prompt } });
  if (decisionStatus?.status === "ready") {
    const questions: FastDecisionQuestion[] = messages.map(message => ({
      id: message.id, kind: "judge", instructions: "Does this message state the understanding that the user wants forgotten?",
    }));
    work = await inference.decide(work, { purpose: "memory-organization", goal: item.content,
      materials: messages.map(message => ({ id: message.id, text: message.text })), questions,
    }, decisionStatus, result => {
      const answers = new Map(result.answers.filter(answer => answer.kind === "judge").map(answer => [answer.id, answer.value >= 0.5]));
      return messages.every(message => answers.has(message.id)) ? messages.map(message => answers.get(message.id) ? 2 : 1) : [];
    });
    if (work.decision?.length === messages.length) {
      await inference.finish(work);
      await inference.release(work.workId, false);
      return messages.filter((_, index) => work.decision![index] === 2).map(message => message.id);
    }
  }
  const generated = await inference.generate(work, system, prompt);
  try {
    const ids: unknown = JSON.parse(generated.text);
    const allowed = new Set(messages.map(message => message.id));
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !allowed.has(id)))
      throw new Error("The memory model returned a message outside the original paragraphs");
    await inference.finish(generated.work);
    await inference.release(generated.work.workId, false);
    return [...new Set(ids)] as string[];
  } catch (error) { await inference.reject(generated.work); throw error; }
}
