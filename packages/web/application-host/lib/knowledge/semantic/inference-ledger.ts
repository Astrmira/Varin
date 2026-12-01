/** Host facade over the existing semantic storage process; never a second DB owner. */
import { knowledgeStoreProcess } from "../store-process.js";
import type { SemanticInferenceLedger, SemanticInferenceLedgerOpenOptions } from "./inference-ledger-contract.js";
export type { SemanticInferenceLedger, SemanticInferenceLedgerIdentity, SemanticInferenceOperation,
  SemanticInferenceAdmission, SemanticInferenceAdmissionResult, SemanticInferenceSettlement,
  SemanticInferenceFact, SemanticInferenceFactFilter } from "./inference-ledger-contract.js";
export { semanticInferenceOperationKey } from "./inference-ledger-contract.js";

export function createSemanticInferenceLedger(options: SemanticInferenceLedgerOpenOptions): SemanticInferenceLedger {
  type Binding = { owner: ReturnType<typeof knowledgeStoreProcess>; storeId: number };
  let binding: Binding | undefined;
  let opening: Promise<Binding> | undefined;
  let closed = false;
  let closing: Promise<void> | null = null;
  const pending = new Set<Promise<unknown>>();
  const open = (): Promise<Binding> => {
    if (binding && !binding.owner.failed) return Promise.resolve(binding);
    return opening ??= (async () => {
      if (binding) {
        await binding.owner.release(binding.storeId);
        await binding.owner.exited;
        binding = undefined;
      }
      const owner = knowledgeStoreProcess('semantic');
      const storeId = owner.register({ revision: () => {}, notify: () => {} });
      try {
        await owner.request(storeId, 'semantic', ['inference-open', options]);
        return binding = { owner, storeId };
      } catch (error) {
        await owner.release(storeId);
        throw error;
      }
    })().finally(() => { opening = undefined; });
  };
  const call = async <T>(method: string, args: unknown[]): Promise<T> => {
    const { owner, storeId } = await open();
    return await owner.request(storeId, 'semantic', [`inference-${method}`, ...args]) as T;
  };
  const track = <T>(operation: () => Promise<T>): Promise<T> => {
    if (closed || closing) return Promise.reject(new Error("Semantic inference ledger is closed"));
    // Once admission may have reached the owner, always observe the durable
    // acknowledgement before deciding whether an external request may be sent.
    const task = Promise.resolve().then(operation);
    pending.add(task);
    void task.finally(() => pending.delete(task)).catch(() => {});
    return task;
  };
  return {
    admit: input => track(() => call("admit", [input])),
    settle: (token, settlement) => track(() => call("settle", [token, settlement])),
    read: key => track(() => call("read", [key])),
    list: (filter = {}) => track(() => call("list", [filter])),
    retireScope: workspaceId => track(() => call("retireScope", [workspaceId])),
    close: () => {
      if (closed) return Promise.resolve();
      if (closing) return closing;
      closing = (async () => {
        await Promise.allSettled([...pending]);
        if (binding) {
          const { owner, storeId } = binding;
          try {
            if (!owner.failed) await owner.request(storeId, 'semantic', ['inference-close']);
          } finally {
            if (owner.failed) {
              binding = undefined;
              await owner.release(storeId);
              await owner.exited;
            }
          }
          if (binding) {
            binding = undefined;
            await owner.release(storeId);
          }
        }
        closed = true;
      })().catch(error => { closing = null; throw error; });
      return closing;
    },
  };
}
