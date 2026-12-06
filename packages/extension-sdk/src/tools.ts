import {
  parseVarinExtensionServiceProvision, parseVarinToolJson,
  type JsonValue, type VarinExtensionServiceProvision, type VarinExtensionToolDeclaration,
  type NestedToolInput, type NestedToolReceipt, type NestedToolInspection, type OutputPart, type IncomingMedia, parseIncomingOutputPart,
  type VarinToolEffectReport,
  VARIN_DEFERRED_EFFECT_CAPABILITY, type VarinDeferredEffectContext, type VarinDeferredAttachmentPage, type VarinDeferredMediaChunk,
} from "@varin/extension-contract";
import type { VarinBrokeredHostContext, VarinHostServiceInvocationContext } from "./index.js";

export type VarinToolServiceDeclaration = VarinExtensionServiceProvision & { tool: VarinExtensionToolDeclaration };
import { VARIN_RUNTIME_TOOLS_CAPABILITY } from '@varin/extension-contract';
export { VARIN_RUNTIME_TOOLS_CAPABILITY } from '@varin/extension-contract';
export type { NestedToolInput, NestedToolReceipt, NestedToolInspection } from '@varin/extension-contract';
export type { VarinToolEffectReport, VarinToolEffectStatus } from '@varin/extension-contract';
export { VARIN_DEFERRED_EFFECT_CAPABILITY };
export type { VarinDeferredEffectContext, VarinDeferredAttachmentPage, VarinDeferredMediaChunk };
export type { VarinDeferredArtifactSelection, VarinDeferredEffectPart } from '@varin/extension-contract';
type ReconcileEffect<TInput> = (input: TInput, call: VarinHostServiceInvocationContext
  & Pick<VarinDeferredEffectContext, 'operationId' | 'connection'> & { receipt: JsonValue }) =>
  VarinToolEffectReport | Promise<VarinToolEffectReport>;
export type NestedToolList = Extract<NestedToolInspection, { action: 'list' }>;
export type NestedToolDescription = Extract<NestedToolInspection, { action: 'describe' }>;
export interface VarinToolInvocationContext extends VarinHostServiceInvocationContext {
  output(part: OutputPart<IncomingMedia>): Promise<void>;
  readonly tools: {
    list(): Promise<NestedToolList>;
    describe(name: string): Promise<NestedToolDescription>;
    invoke(input: NestedToolInput): Promise<NestedToolReceipt>;
  };
}

/** Register the exact descriptor imported from the package's manifest. The Host compiles its
 * schemas and admits calls; the SDK cannot grant permissions or author execution/resource facts. */
export function provideTool<TInput extends JsonValue = JsonValue>(
  context: VarinBrokeredHostContext,
  declaration: unknown,
  execute: (input: TInput, call: VarinToolInvocationContext) => JsonValue | Promise<JsonValue>,
): void {
  registerTool(context, parseVarinExtensionServiceProvision(declaration), execute);
}

/** The original Operation ID can be used to derive a stable provider request key. */
export function provideEffectTool<TInput extends JsonValue = JsonValue>(
  context: VarinBrokeredHostContext,
  declaration: unknown,
  execute: (input: TInput, call: VarinToolInvocationContext & { readonly operationId: string }) =>
    VarinToolEffectReport | Promise<VarinToolEffectReport>,
): void {
  const descriptor = parseVarinExtensionServiceProvision(declaration);
  if (descriptor.tool?.resultMode !== 'effect-report' || descriptor.tool.afterRun) throw new Error('Synchronous effect tools must declare resultMode: effect-report');
  registerTool<TInput>(context, descriptor, async (input, call) => {
    const operationId = await call.capabilities.call(VARIN_RUNTIME_TOOLS_CAPABILITY, 'operationId', {});
    if (typeof operationId !== 'string' || !operationId) throw new Error('Missing original Operation ID');
    call.signal.throwIfAborted();
    return execute(input, { ...call, operationId });
  });
}

export function provideDeferredEffectTool<TInput extends JsonValue = JsonValue>(
  context: VarinBrokeredHostContext,
  declaration: unknown,
  execute: (input: TInput, call: VarinHostServiceInvocationContext & VarinDeferredEffectContext & {
    readAttachment(ref: string, offset?: number, length?: number): Promise<VarinDeferredAttachmentPage>;
    readMedia(ref: string, chunkIndex: number): Promise<VarinDeferredMediaChunk>;
  }) => VarinToolEffectReport | Promise<VarinToolEffectReport>,
  reconcile?: ReconcileEffect<TInput>,
): void {
  const descriptor = parseVarinExtensionServiceProvision(declaration);
  if (!descriptor.tool?.afterRun) throw new Error('Deferred effect tools must declare afterRun');
  if (Boolean(descriptor.tool.afterRun.reconcile) !== Boolean(reconcile)) throw new Error('Deferred effect reconciliation must match the manifest');
  registerTool<TInput>(context, descriptor, async (input, call) => {
    const capability = (method: string, params: JsonValue) => call.capabilities.call(VARIN_DEFERRED_EFFECT_CAPABILITY, method, params);
    const original = await capability('context', {}) as unknown as VarinDeferredEffectContext;
    call.signal.throwIfAborted();
    return execute(input, {
      signal: call.signal, callId: call.callId, capabilities: call.capabilities, ...original,
      readAttachment: async (ref, offset, length) => await capability('readAttachment', {
        ref, ...(offset === undefined ? {} : { offset }), ...(length === undefined ? {} : { length }),
      }) as unknown as VarinDeferredAttachmentPage,
      readMedia: async (ref, chunkIndex) => await capability('readMedia', { ref, chunkIndex }) as unknown as VarinDeferredMediaChunk,
    });
  }, reconcile);
}

function registerTool<TInput extends JsonValue>(
  context: VarinBrokeredHostContext,
  descriptor: VarinExtensionServiceProvision,
  execute: (input: TInput, call: VarinToolInvocationContext) => JsonValue | Promise<JsonValue>,
  reconcile?: ReconcileEffect<TInput>,
): void {
  if (!descriptor.tool) throw new Error("Tool service declaration requires tool metadata");
  const inspection = parseVarinToolJson(descriptor);
  context.services.provide(descriptor, {
    inspect: args => {
      if (args.length !== 0) throw new Error("Tool inspect takes no arguments");
      return parseVarinToolJson(inspection);
    },
    execute: async (args, call) => {
      if (args.length !== 1) throw new Error("Tool execute takes exactly one input");
      call.signal.throwIfAborted();
      const input = parseVarinToolJson(args[0], "tool input") as TInput;
      // A late result is still a real callback completion. Its disposition belongs to the Host.
      const scoped: VarinToolInvocationContext = { ...call, output: async part => { await call.capabilities.call(VARIN_RUNTIME_TOOLS_CAPABILITY, 'output', parseVarinToolJson(parseIncomingOutputPart(part))); }, tools: {
        list: async () => await call.capabilities.call(VARIN_RUNTIME_TOOLS_CAPABILITY, 'list', {}) as unknown as NestedToolList,
        describe: async name => await call.capabilities.call(VARIN_RUNTIME_TOOLS_CAPABILITY, 'describe', { name }) as unknown as NestedToolDescription,
        invoke: async value => await call.capabilities.call(VARIN_RUNTIME_TOOLS_CAPABILITY, 'invoke',
          parseVarinToolJson(value)) as unknown as NestedToolReceipt,
      } };
      return parseVarinToolJson(await execute(input, scoped), "tool output");
    },
    ...(reconcile && { reconcile: async (args: JsonValue[], call: VarinHostServiceInvocationContext) => {
      if (args.length !== 2) throw new Error("Effect reconciliation requires the original input and receipt");
      const { operationId, connection } = await call.capabilities.call(VARIN_DEFERRED_EFFECT_CAPABILITY, 'context', {}) as unknown as VarinDeferredEffectContext;
      call.signal.throwIfAborted();
      return parseVarinToolJson(await reconcile(parseVarinToolJson(args[0], 'tool input') as TInput,
        { ...call, operationId, connection, receipt: parseVarinToolJson(args[1], 'original receipt') }), 'reconciliation result');
    } }),
  });
}
