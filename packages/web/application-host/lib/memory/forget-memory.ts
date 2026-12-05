import { randomUUID } from "node:crypto";
import type { ModelSelection, FastDecisionQuestion } from "@varin/protocol";
import type { Knowledge } from "../knowledge/store.js";
import type { createMemoryInference } from "./memory-inference.js";
import type { ParagraphMessage } from "./organize-paragraph.js";
const owner = { kind: "external" as const, identity: "memory.forget", epoch: randomUUID() };

export async function locateForgottenMessages(input: {
  item: Knowledge;
  messages: ParagraphMessage[];
  scopeId: string;
  model(): Promise<ModelSelection | null>;
  inference: ReturnType<typeof createMemoryInference>;
}): Promise<string[]> {
  if (!input.messages.length) return [];
  const { item, inference, messages } = input;
  const system = "The user wants the Bot to forget an understanding. Identify original messages that state that understanding, so the program can keep them out of future model requests. Return a JSON array of message IDs. Include only messages that actually communicate the understanding.";
  const prompt = JSON.stringify({ understanding: item.content, messages });
  const capture = await inference.captureDecision("memory-organization").catch(() => null);
  if (capture?.status === "ready") {
    const questions: FastDecisionQuestion[] = messages.map(message => ({
      id: message.id, kind: "judge", instructions: "Does this message state the understanding that the user wants forgotten?",
    }));
    try {
      const result = await capture.lease.run({ operationId: `memory-forget:${randomUUID()}`, executorOwner: owner }, new AbortController().signal,
        session => session.decide({ purpose: "memory-organization", goal: item.content,
          materials: messages.map(message => ({ id: message.id, text: message.text })), questions }));
      const answers = new Map(result.answers.filter(answer => answer.kind === "judge").map(answer => [answer.id, answer.value >= 0.5]));
      if (messages.every(message => answers.has(message.id))) return messages.filter(message => answers.get(message.id)).map(message => message.id);
    } catch { /* The preview can still use the generative locator. */ }
    finally { capture.lease.release(); }
  }
  const model = await input.model();
  if (!model) return []; // The preview still lets the user choose original messages.
  const work = await inference.admit({ key: randomUUID(), scopeId: input.scopeId, mode: "selection", spans: [],
    recipe: { kind: "memory-forget", binding: await inference.bind(model), system, prompt } });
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
