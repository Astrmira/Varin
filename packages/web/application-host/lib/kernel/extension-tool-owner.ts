import { DORMANT_SCRIPT_IDENTITY, VARIN_BUILTIN_SCRIPT_EXTENSION_ID, isScriptService } from './dormant-script-contract.js';
import { createHostModelReferences, resolveHostToolArguments, projectHostToolData } from './model-references.js';
import type { OutputPart, IncomingMedia } from './protocol.generated.js';
/** Ordinary installed services, selected and prepared by the existing routing/supervisor owner. */
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { varinHostActivation } from '@varin/extension-builtins';
import {
  HostCompositionPreparationRequiredError,
  HostBindingRestoreError,
  type ApplicationExtensionRuntime,
  type HostInvocationScope,
  type HostServiceBinding,
  type HostServiceOwnerIdentity,
} from '@varin/extension-host';
import {
  parseVarinExtensionServiceProvision,
  parseVarinToolEffectReport,
  parseVarinToolJson,
  type VarinExtensionServiceProvision,
  type VarinExtensionHostStateSnapshot,
  type VarinToolEffectStatus,
} from '@varin/extension-contract';
import {
  evaluatePermissionSubjects,
  validatePermissionMode,
  validatePermissionRule,
  type PermissionPolicy,
  type PermissionSubject,
  type WorkFocusId,
} from '@varin/protocol';
import { compileToolJsonSchema, deferToolJsonSchema, describeToolSchemaFailure } from '../models/schema.js';
import type { ThreadToolPreparation, AgentSettingsSnapshot } from '@varin/application-client';
import type { KernelClient } from './kernel-client.js';
import type {
  ExecutorOwner,
  Effect,
  ExtensionToolBinding,
  HostToolCall,
  LaunchIntent,
  LaunchTool,
  Operation,
  Outcome,
  Run,
} from './protocol.generated.js';
import {
  undispatchedToolReceipt,
  type HostToolLease,
  type ToolExecutionReceipt,
} from './tool-bridge.js';
import { permissionService } from './permission-service.js';
import type { PermissionJudge } from './permission-judge.js';
import { withToolConfirmation } from './tool-confirmation.js';
import { HostToolAdmissionError } from './tool-admission.js';
import type { DeferredExtensionEffects, PreparedDelivery } from './deferred-extension-effects.js';
import { deferredEffectSchema, readDeferredEffectInput, reviewDelivery, type DeliveryReview } from './deferred-effect-input.js';
import {
  withToolInvocation,
  type ToolInvocationAuthority,
  type PermissionSettingsRevision,
} from './tool-invocation.js';
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const reportedEffects: Record<VarinToolEffectStatus, { outcome: Outcome; effect: Effect }> = {
  applied: { outcome: 'succeeded', effect: 'confirmed' },
  rejected: { outcome: 'failed', effect: 'none' },
  partial: { outcome: 'failed', effect: 'partial' },
  unknown: { outcome: 'indeterminate', effect: 'unknown' },
};
type ExtensionResult = Extract<ToolExecutionReceipt['completion'], { kind: 'result' }>;
function extensionResult(reportsEffect: boolean, readOnly: boolean, output: unknown,
  valid: (data: unknown) => boolean): { completion: ExtensionResult; validOutput: boolean } {
  const report = reportsEffect ? parseVarinToolEffectReport(output) : null;
  const data = report ? report.data : output;
  const settlement = report && reportedEffects[report.status];
  const invalidReport = reportsEffect && !report;
  if (invalidReport || !valid(data)) return { validOutput: false, completion: {
    kind: 'result',
    outcome: readOnly || (settlement && settlement.effect !== 'unknown') ? 'failed' : 'indeterminate',
    effect: settlement ? settlement.effect : readOnly ? 'none' : 'unknown',
    content: { data: { error: invalidReport ? 'extension_tool_effect_report_invalid' : 'extension_tool_output_schema_invalid', output }, parts: [] },
  } };
  return { validOutput: true, completion: {
    kind: 'result', ...(settlement || { outcome: 'succeeded', effect: readOnly ? 'none' : 'confirmed' }), content: { data, parts: [] },
  } };
}

// Compatibility services remain bindable by frozen runs, but are not new model tools.
function compatibilityOnlyTool(descriptor: VarinExtensionServiceProvision): boolean {
  const { id, version } = descriptor;
  return id === 'varin.office.read' || id === 'varin.office.render'
    || version === 1 && id === 'varin.web.read'
    || version < 3 && (id === 'varin.office.write' || id === 'varin.office.export');
}

// Stable declaration identity does not depend on object property insertion order.
function canonical(v: unknown): string {
  return JSON.stringify(v, (_key, value) =>
    object(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, value[k]]),
        )
      : value,
  );
}
export function extensionToolSchema(
  descriptor: VarinExtensionServiceProvision,
  legacyDelivery = false,
): LaunchTool {
  const tool = descriptor.tool;
  if (!tool) throw new Error('service_has_no_tool_declaration');
  const delivery = !legacyDelivery && tool.afterRun;
  return {
    ...(tool.requirements ? { requirements: structuredClone(tool.requirements) } : {}),
    name: tool.name,
    version: createHash('sha256').update(canonical(descriptor)).update(delivery ? '\ndelivery-input-v2' : '').digest('hex'),
    description: delivery ? `${tool.description} Runs after a successful task. Use delivery.mode=rule to propose repeating it on this branch without running the action now.` : tool.description,
    schema: delivery ? deferredEffectSchema(tool.inputSchema, delivery) : structuredClone(tool.inputSchema),
    output_schema: structuredClone(tool.outputSchema),
    metadata: {
      ...(tool.disclosure ? { disclosure: structuredClone(tool.disclosure) } : {}),
      service_id: descriptor.id,
      service_version: descriptor.version,
      completion: tool.completion,
      ...(tool.lifetime ? { lifetime: tool.lifetime } : {}),
      operation: tool.operation,
      ...(tool.examples ? { examples: structuredClone(delivery ? tool.examples.map(input => ({ input })) : tool.examples) } : {}),
      ...(tool.source ? { source: structuredClone(tool.source) } : {}),
    },
  };
}
export interface ExtensionToolLease {
  declaration?: VarinExtensionServiceProvision;
  binding: ExtensionToolBinding;
  generation: number;
  lease: HostToolLease;
  revocationSignal: AbortSignal;
  deferred?: {
    owner: HostServiceOwnerIdentity;
    options: NonNullable<NonNullable<VarinExtensionServiceProvision['tool']>['afterRun']>;
    validate(input: unknown): ReturnType<typeof parseVarinToolJson>;
    invoke(input: ReturnType<typeof parseVarinToolJson>, scope: HostInvocationScope, signal: AbortSignal): Promise<ToolExecutionReceipt>;
    reconcile?(input: ReturnType<typeof parseVarinToolJson>, originalReceipt: unknown, scope: HostInvocationScope, signal: AbortSignal): Promise<ExtensionResult>;
  };
}
export interface ExtensionToolConfiguration {
  (descriptor: VarinExtensionServiceProvision, original?: string | null): string | null;
  enabled?(descriptor: VarinExtensionServiceProvision): boolean;
  declaration?(descriptor: VarinExtensionServiceProvision, identity: string | null): VarinExtensionServiceProvision;
  retain?(descriptor: VarinExtensionServiceProvision, identity: string | null): () => void;
  retainPreparation?(): () => void;
  release?(): void;
}
/** Preserve the other owners' availability and lease hooks when composing configuration. */
export function extendToolConfiguration(
  previous: ExtensionToolConfiguration | undefined,
  resolve: ExtensionToolConfiguration,
  available?: (descriptor: VarinExtensionServiceProvision) => boolean | undefined,
): ExtensionToolConfiguration {
  return Object.assign(resolve, previous, {
    enabled: (descriptor: VarinExtensionServiceProvision) => available?.(descriptor) ?? previous?.enabled?.(descriptor) ?? true,
  });
}
/** One explicit tool toggle applies to every extension, in addition to owner readiness. */
export function configuredToolAvailability(snapshot: AgentSettingsSnapshot, previous: ExtensionToolConfiguration): ExtensionToolConfiguration {
  const global = object(snapshot.global.harness) ? snapshot.global.harness : {};
  const project = snapshot.projectTrusted && object(snapshot.project.harness) ? snapshot.project.harness : {};
  const tools = { ...(object(global.tools) ? global.tools : {}), ...(object(project.tools) ? project.tools : {}) };
  return extendToolConfiguration(previous, (descriptor, original) => previous(descriptor, original),
    descriptor => descriptor.tool && tools[descriptor.tool.name] === false ? false : undefined);
}
class ExtensionToolConfigurationError extends Error {
  constructor(serviceId: string, cause: unknown) {
    super(`extension_tool_configuration_unavailable:${serviceId}`, { cause });
  }
}
export interface ExtensionToolRun {
  runId: string;
  threadId: string;
  source: LaunchIntent['selection']['source'];
  lazyWorkLocation?: LaunchIntent['selection']['lazy_work_location'];
  deferredProcessAvailable?: boolean;
  projectId?: string;
  fixed?: boolean;
  toolNames?: readonly string[];
  workFocus?: WorkFocusId;
}
class ExtensionToolSourceError extends Error {
  constructor(serviceId: string, dependency: string) {
    super(`extension_tool_source_unavailable:${serviceId}:requires_${dependency}`);
  }
}
/** Availability projection of the original declaration, never a grant or dispatch fence. */
function sourceAvailable(requirements: LaunchTool['requirements'], run: ExtensionToolRun): boolean {
  if (!requirements) return true;
  if (run.source) return requirements.source === 'source'
    || (requirements.source === 'physical' && run.source.mode !== 'fixed_branch')
    || (requirements.source === 'live' && run.source.mode === 'live_root');
  return requirements.source === 'physical' && !requirements.process && run.lazyWorkLocation != null;
}
function requireToolSource(serviceId: string, requirements: LaunchTool['requirements'], run: ExtensionToolRun): void {
  if (requirements && !sourceAvailable(requirements, run)) throw new ExtensionToolSourceError(serviceId, requirements.source);
}
export interface ExtensionToolOwnerOptions {
  runtime: ApplicationExtensionRuntime;
  kernel: KernelClient;
  currentPolicy(runId: string): Promise<PermissionPolicy>;
  deferredEffects?: () => DeferredExtensionEffects | undefined;
  judgePermission?: PermissionJudge;
  /** Trusted domain normalization; batch items and sensitive management targets keep their real scope. */
  permissionSubjects?(tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<PermissionSubject[] | undefined>;
  /** Domain configuration is captured once by the ordinary Run preparation owner. */
  prepareConfiguration?(run: ExtensionToolRun, required: readonly ExtensionToolBinding[]): Promise<ExtensionToolConfiguration>;
  configurationIdentity?: ExtensionToolConfiguration;
  subscribeConfiguration?(listener: () => void): () => void;
}
// Only exact, application-owned declarations enter this bounded cache. A plugin or a dynamic
// configuration must still pass schema compilation before its declaration is published.
const hostValidators = new Map<string, { version: string; input: ReturnType<typeof deferToolJsonSchema>; output: ReturnType<typeof deferToolJsonSchema> }>();
function toolValidators(schema: LaunchTool, staticSlot?: string) {
  if (!staticSlot) {
    const input = compileToolJsonSchema(schema.schema), output = compileToolJsonSchema(schema.output_schema);
    return { input: () => input, output: () => output };
  }
  const previous = hostValidators.get(staticSlot);
  if (previous?.version === schema.version) return previous;
  const compiled = { version: schema.version, input: deferToolJsonSchema(structuredClone(schema.schema)),
    output: deferToolJsonSchema(structuredClone(schema.output_schema)) };
  hostValidators.set(staticSlot, compiled);
  return compiled;
}

export async function retainExtensionTool(
  options: ExtensionToolOwnerOptions,
  selected: HostServiceBinding,
  required?: ExtensionToolBinding,
  _workFocus?: ExtensionToolRun['workFocus'],
): Promise<ExtensionToolLease> {
  const { runtime, kernel } = options,
    pin = (() => { try { return selected.pin(); } catch (error) { selected.release(); throw error; } })();
  let releaseConfiguration: (() => void) | undefined;
  try {
    const originalDescriptor = parseVarinExtensionServiceProvision(selected.descriptor);
    const provider = runtime.services
      .getSnapshot()
      .providers.find((p) => p.providerId === selected.providerId);
    const artifact =
      provider && runtime.supervisor.getRetainedArtifactIdentity(provider);
    if (!provider || !artifact || !selected.composition)
      throw new Error('extension_tool_artifact_unavailable');
    let configurationIdentity: string | null;
    try {
      configurationIdentity = options.configurationIdentity?.(originalDescriptor, required ? required.configurationIdentity : undefined) ?? null;
    } catch (error) { throw new ExtensionToolConfigurationError(originalDescriptor.id, error); }
    if (configurationIdentity === DORMANT_SCRIPT_IDENTITY && (
      provider.extensionId !== VARIN_BUILTIN_SCRIPT_EXTENSION_ID || runtime.supervisor.isRetainedBuiltin?.(provider) !== true
      || !isScriptService(originalDescriptor.id, originalDescriptor.version)
    )) throw new ExtensionToolSourceError(originalDescriptor.id, 'physical');
    const descriptor = parseVarinExtensionServiceProvision(options.configurationIdentity?.declaration?.(originalDescriptor, configurationIdentity) ?? originalDescriptor);
    const afterRun = descriptor.tool!.afterRun;
    const legacyDelivery = !!(afterRun && required && required.tool.version === extensionToolSchema(descriptor, true).version);
    const schema = extensionToolSchema(descriptor, legacyDelivery);
    const alwaysDeclared = required?.tool.metadata?.always_declared === true;
    if (alwaysDeclared) schema.metadata!.always_declared = true;
    releaseConfiguration = options.configurationIdentity?.retain?.(descriptor, configurationIdentity);
    // Null states that this service has no separate configuration authority.
    const binding: ExtensionToolBinding = {
      providerKey: selected.providerKey,
      extensionId: provider.extensionId,
      extensionVersion: provider.extensionVersion,
      serviceId: descriptor.id,
      serviceVersion: descriptor.version,
      artifactIntegrity: artifact,
      composition: selected.composition,
      declarationHash: schema.version,
      configurationIdentity,
      tool: schema,
    };
    if (required && !isDeepStrictEqual(binding, required))
      throw new HostBindingRestoreError('tool', 'binding_changed', required.providerKey);
    const references = createHostModelReferences(kernel);
    const referenceFields = descriptor.tool!.references;
    const referenceDeclaration = { trustedBuiltin: runtime.supervisor.isRetainedBuiltin?.(provider) === true, extensionId: binding.extensionId, serviceId: binding.serviceId,
      ...(referenceFields && { references: afterRun && !legacyDelivery && referenceFields.inputs ? {
        ...referenceFields, inputs: referenceFields.inputs.map(field => ({ ...field, path: '/input' + field.path })),
      } : referenceFields }) };
    const directHost = runtime.supervisor.isHostBuiltin?.(provider) === true;
    const validators = toolValidators(afterRun ? { ...schema, schema: descriptor.tool!.inputSchema } : schema, directHost && isDeepStrictEqual(descriptor, originalDescriptor)
      ? `${binding.extensionId}:${binding.serviceId}@${binding.serviceVersion}` : undefined);
    const approved = new Map<string, { identity: string; policy: string; subjects: PermissionSubject[];
      permissionSettingsRevision?: PermissionSettingsRevision; arguments: ReturnType<typeof parseVarinToolJson>;
      prepared?: PreparedDelivery; review?: DeliveryReview }>();
    let released = false;
    const policy = async (run: string) => {
      const current = await options.currentPolicy(run);
      const value = {
        mode: validatePermissionMode(current.mode),
        rules: current.rules.map((rule) => validatePermissionRule(rule)),
      };
      return {
        value,
        identity: createHash('sha256').update(canonical(value)).digest('hex'),
      };
    };
    const assertAvailable = (call: HostToolCall) => {
      if (
        released ||
        call.name !== schema.name ||
        call.schemaVersion !== schema.version
      )
        throw new Error('extension_tool_binding_changed');
      pin.assertAvailable();
    };
    const validateInput = (input: unknown) => {
      let args: ReturnType<typeof parseVarinToolJson>;
      try { args = parseVarinToolJson(input); }
      catch {
        throw new HostToolAdmissionError('extension_tool_input_schema_invalid', 'Tool arguments must be a valid JSON value.');
      }
      const schemaCheck = validators.input();
      if (!schemaCheck(args)) {
        throw new HostToolAdmissionError('extension_tool_input_schema_invalid',
          `Invalid arguments for ${schema.name}: ${describeToolSchemaFailure(schemaCheck, args)}.`);
      }
      return args;
    };
    const validate = (call: HostToolCall, input: unknown = call.arguments) => {
      assertAvailable(call);
      return validateInput(input);
    };
    const permissionSubjects = async (call: HostToolCall, signal: AbortSignal, resolved: unknown = call.arguments) => {
      const args = object(resolved) ? resolved : { input: resolved };
      const declared = await options.permissionSubjects?.(call.name, args, signal);
      return { subjects: declared ?? [{ tool: call.name, arguments: args }], semantic: declared !== undefined };
    };
    const authority = async (
      call: HostToolCall,
      signal: AbortSignal,
      owner: ExecutorOwner,
    ): Promise<ToolInvocationAuthority> => {
      const [op, run, launch] = await Promise.all([
        kernel.agentRuntimeRequest<Operation, 'runtime.operation.inspect'>(
          'runtime.operation.inspect',
          { operationId: call.operationId },
          signal,
        ),
        kernel.agentRuntimeRequest<Run, 'runtime.run.inspect'>(
          'runtime.run.inspect',
          { runId: call.runId },
          signal,
        ),
        kernel.agentRuntimeRequest<
          LaunchIntent | null,
          'runtime.launch.inspect'
        >('runtime.launch.inspect', { runId: call.runId }, signal),
      ]);
      const intent = op.intent;
      if (
        op.id !== call.operationId ||
        op.run_id !== call.runId ||
        run.id !== call.runId ||
        !launch ||
        launch.run_id !== call.runId ||
        op.phase !== 'running' ||
        op.cancel_requested ||
        run.cancel_requested ||
        !object(intent) ||
        !object(intent.call) ||
        !isDeepStrictEqual(intent.origin, call.origin) ||
        intent.call.call_id !== call.callId ||
        intent.call.name !== call.name ||
        intent.call.schema_version !== call.schemaVersion ||
        !isDeepStrictEqual(intent.call.arguments, call.arguments) ||
        !isDeepStrictEqual(op.execution_owner, owner)
      )
        throw new Error('extension_tool_invocation_unavailable');
      return {
        invocationId: randomUUID(),
        runId: call.runId,
        threadId: run.thread_id,
        ...(typeof run.principal_id === 'string' ? { principalId: run.principal_id } : {}),
        operationId: call.operationId,
        callId: call.callId,
        executorOwner: owner,
        origin: call.origin,
        toolName: call.name,
        operation: descriptor.tool!.operation,
        completion: descriptor.tool!.completion,
        arguments: structuredClone(call.arguments),
        source: launch.selection.source,
        configurationIdentity: binding.configurationIdentity,
      };
    };
    const lease: HostToolLease = {
      ...(directHost ? { ownerKind: 'builtin-host' as const } : {}),
      releaseSelection: () => selected.release(),
      extensionBinding: binding,
      slot: `extension:${binding.serviceId}@${binding.serviceVersion}`,
      implementationIdentity: directHost ? `builtin-host:${selected.providerId}` : selected.providerId,
      binding: {
        reference: binding.providerKey,
        generation: provider.generation,
        resources: {},
        tools: [schema],
      },
      revocationSignal: () => pin.revocationSignal,
      available: () => {
        try {
          pin.assertAvailable();
          return !released;
        } catch {
          return false;
        }
      },
      async authorize(call, signal) {
        const combined = AbortSignal.any([signal, pin.revocationSignal]);
        combined.throwIfAborted();
        const resolved = await resolveHostToolArguments(references, call, referenceDeclaration, combined);
        const plan = afterRun && !legacyDelivery ? readDeferredEffectInput(call.arguments, afterRun) : undefined;
        const args = validate(call, plan && object(resolved) ? resolved.input : resolved), identity = canonical(call);
        const { subjects, semantic } = await permissionSubjects(call, combined, args);
        let current = await policy(call.runId);
        const decision = evaluatePermissionSubjects(subjects, current.value),
          previous = approved.get(call.operationId);
        if (
          decision.decision === 'deny' ||
          (previous &&
            (previous.identity !== identity ||
              previous.policy !== current.identity || !isDeepStrictEqual(previous.subjects, subjects)))
        )
          throw new Error('extension_tool_permission_changed');
        let permissionSettingsRevision = previous?.permissionSettingsRevision;
        let prepared = previous?.prepared;
        let review = previous?.review;
        if (afterRun && !prepared) {
          const deferred = options.deferredEffects?.();
          if (!deferred) throw new Error('Deferred effects are unavailable');
          prepared = await deferred.prepare({ binding, runId: call.runId, owner: provider, args, options: afterRun,
            ...(plan && { delivery: plan.delivery }) }, combined);
          if (plan) review = reviewDelivery(descriptor.tool!, plan.input, plan.delivery, prepared.review);
        }
        const confirmation = review?.mode === 'rule' ? 'always' : descriptor.tool!.confirmation;
        const smartAllowed = !previous && !confirmation && !semantic && decision.smartEligible && await options.judgePermission?.({
          operationId: call.operationId, name: schema.name, description: schema.description,
          operation: descriptor.tool!.operation, schema: schema.schema, arguments: plan ? call.arguments : args,
        }, combined);
        if (!previous && (confirmation === 'always' || decision.decision === 'ask' && !smartAllowed))
          permissionSettingsRevision = await permissionService(kernel).authorize(
            call,
            {
              ownerReference: binding.providerKey,
              ownerGeneration: provider.generation,
              toolSchemaVersion: schema.version,
              policyGeneration: current.identity,
              ...(review && { delivery: review }),
              reason: review?.mode === 'rule' ? 'Save this action for future successful tasks on this branch.'
                : afterRun
                ? (afterRun.includeReply
                  ? 'Approve this target, any selected artifacts, and the task’s future final reply with its files and media. Delivery starts only if the task succeeds.'
                  : afterRun.artifacts
                    ? 'Approve this target and the selected versions of its artifacts. Delivery starts only if the task succeeds.'
                    : 'Approve these arguments for one action after this task succeeds.')
                : confirmation === 'always'
                  ? 'Confirm this exact action and full content once. Saved rules and bypass mode do not approve it.'
                  : decision.reason ?? 'Extension tool permission required',
              ...(confirmation ? { confirmation } : {}),
            },
            combined,
            { name: call.name, arguments: object(args) ? args : { input: args },
              ...(semantic ? { subjects } : {}) },
          );
        combined.throwIfAborted();
        assertAvailable(call);
        const latest = await policy(call.runId);
        if (latest.identity !== current.identity) {
          if (evaluatePermissionSubjects(subjects, latest.value).decision !== 'allow') throw new HostToolAdmissionError('extension_tool_permission_changed');
          current = latest;
        }
        approved.set(call.operationId, { identity, policy: current.identity, subjects: structuredClone(subjects),
          ...(permissionSettingsRevision ? { permissionSettingsRevision } : {}), arguments: args,
          ...(prepared && { prepared }), ...(review && { review }) });
      },
      async execute(call, signal, owner): Promise<ToolExecutionReceipt> {
        const combined = AbortSignal.any([signal, pin.revocationSignal]);
        let context: ToolInvocationAuthority;
        let args: ReturnType<typeof parseVarinToolJson>;
        let prepared: PreparedDelivery | undefined;
        let review: DeliveryReview | undefined;
        try {
          combined.throwIfAborted();
          assertAvailable(call);
          // Claim the one-action approval synchronously before any async validation.
          // Concurrent execute calls must never mint two scopes from the same approval.
          const previous = approved.get(call.operationId);
          approved.delete(call.operationId);
          const current = await policy(call.runId);
          const { subjects } = await permissionSubjects(call, combined, previous?.arguments);
          if (
            !previous ||
            previous.identity !== canonical(call) ||
            previous.policy !== current.identity ||
            !isDeepStrictEqual(previous.subjects, subjects) ||
            evaluatePermissionSubjects(subjects, current.value).decision === 'deny'
          )
            throw new Error('authorization changed');
          args = previous.arguments;
          ({ prepared, review } = previous);
          const settingsSurface = referenceDeclaration.trustedBuiltin && referenceDeclaration.serviceId.startsWith('varin.settings.')
            ? await references.target(call.operationId,'host.settings.surface',call.arguments,combined) as ToolInvocationAuthority['settingsSurface'] | null : null;
          context = { ...await authority(call, combined, owner),
            ...(settingsSurface ? {settingsSurface}:{}),
            ...(!isDeepStrictEqual(args, call.arguments) ? { resolvedArguments: structuredClone(args) } : {}),
            ...(previous.permissionSettingsRevision ? { permissionSettingsRevision: previous.permissionSettingsRevision } : {}) };
          combined.throwIfAborted();
          assertAvailable(call);
        } catch {
          return undispatchedToolReceipt('extension_tool_dispatch_rejected');
        }
        let domainReceipt: ToolExecutionReceipt | undefined;
        let parts: OutputPart<IncomingMedia>[] = [];
        const completeDomain = async (receipt: ToolExecutionReceipt): Promise<ToolExecutionReceipt> => {
          const completion = receipt.completion;
          if (completion.kind === 'not_dispatched') { if (parts.length) throw new Error('Undispatched invocation cannot publish output'); return receipt; }
          const content = { ...completion.content, data: completion.content?.data ?? null, parts: [...(completion.content?.parts ?? []), ...parts] };
          // Only this trusted adapter creates model_data. Extension callback JSON
          // remains ordinary data, even when it contains a property with that name.
          try {
            const model = await projectHostToolData(references, call, referenceDeclaration, content.model_data ?? content.data, context.source, context.resolvedArguments);
            if (!isDeepStrictEqual(model, content.data)) content.model_data = model;
          } catch {
            // A failed presentation registration cannot erase confirmed effects or
            // stop evidence. Original domain receipt remains authoritative.
          }
          return { ...receipt, completion: { ...completion, content } };
        };
        // Scope lifetime follows the actual pin callback, including cancellation/worker exit.
        try {
          if (afterRun) {
            const effects = options.deferredEffects?.();
            if (!effects || !prepared) return undispatchedToolReceipt('deferred_effect_owner_unavailable');
            return await effects.enqueue({ authority: context, options: afterRun, prepared, ...(review && { review }) }, combined);
          }
          const output = await withToolInvocation(
            {
              authority: context,
              owner: provider,
              signal: combined,
              onOutput: value => { parts = value; },
              onEffectReceipt: (receipt) => {
                domainReceipt = receipt;
              },
            },
            (scope) => {
              const execute = () => pin.invoke('execute', [args], combined, scope);
              return descriptor.tool!.confirmation === 'always'
                ? withToolConfirmation(scope, provider, context, execute) : execute();
            },
          );
          if (domainReceipt) return completeDomain(domainReceipt);
          const { completion, validOutput } = extensionResult(descriptor.tool!.resultMode === 'effect-report',
            descriptor.tool!.operation === 'read', output, data => validators.output()(data));
          const receipt = { completion, executor_stopped: true };
          if (!validOutput) return { ...receipt, completion: { ...completion, content: { ...completion.content, parts } } };
          return completeDomain(receipt);
        } catch (error) {
          if (domainReceipt) return completeDomain(domainReceipt);
          // Broker transport keeps dispatched promises pending until actual response or process exit.
          return {
            completion: {
              kind: 'result',
              outcome: descriptor.tool!.operation === 'read' ? 'failed' : 'indeterminate',
              effect: descriptor.tool!.operation === 'read' ? 'none' : 'unknown',
              content: { data: { error: { code: 'extension_tool_callback_failed',
                message: error instanceof Error ? error.message : 'The extension callback failed.' } }, parts },
            },
            executor_stopped: true,
          };
        }
      },
      release() {
        if (!released) {
          released = true;
          releaseConfiguration?.();
          approved.clear();
          pin.release();
          selected.release();
        }
      },
    };
    pin.assertAvailable();
    return {
      binding,
      declaration: originalDescriptor,
      generation: provider.generation,
      lease,
      revocationSignal: pin.revocationSignal,
      ...(descriptor.tool?.afterRun ? { deferred: {
        owner: provider,
        options: descriptor.tool.afterRun,
        validate: validateInput,
        invoke: async (input, scope, signal) => ({
          completion: extensionResult(true, false, await pin.invoke('execute', [input], signal, scope), data => validators.output()(data)).completion,
          executor_stopped: true,
        }),
        ...(descriptor.tool.afterRun.reconcile && { reconcile: async (input, originalReceipt, scope, signal) =>
          extensionResult(true, false, await pin.invoke('reconcile', [input, parseVarinToolJson(originalReceipt)], signal, scope),
            data => validators.output()(data)).completion }),
      } } : {}),
    };
  } catch (error) {
    releaseConfiguration?.();
    pin.release();
    selected.release();
    throw error;
  }
}

/** Retain the same admitted provider generation or reconstruct its immutable composition. */
export async function restoreExtensionTool(options: ExtensionToolOwnerOptions, binding: ExtensionToolBinding,
  routing: { threadId: string; projectId?: string }, signal: AbortSignal): Promise<ExtensionToolLease> {
  const { runtime } = options;
  const original = runtime.services.getSnapshot().providers.find(candidate =>
    candidate.providerKey === binding.providerKey && candidate.extensionId === binding.extensionId
    && candidate.extensionVersion === binding.extensionVersion
    && runtime.supervisor.getRetainedArtifactIdentity(candidate) === binding.artifactIntegrity
    && runtime.supervisor.getRetainedComposition(candidate)?.root === binding.composition.root);
  if (original) return retainExtensionTool(options,
    runtime.services.bindPinned(binding.serviceId, binding.serviceVersion, original.providerId), binding);
  try {
    const selected = await runtime.prepareService({ serviceId: binding.serviceId, version: binding.serviceVersion,
      method: 'execute', args: [], routing }, { signal, frozenComposition: binding.composition });
    return await retainExtensionTool(options, selected, binding);
  } catch (cause) {
    signal.throwIfAborted();
    if (cause instanceof HostBindingRestoreError) throw cause;
    throw new HostBindingRestoreError('tool', 'implementation_unavailable', binding.providerKey, { cause });
  }
}
export interface ExtensionToolScope {
  readonly initial: ExtensionToolLease[];
  /** Ownership of a delivered lease transfers to publish, including if it rejects. */
  start(
    publish: (
      slot: string,
      lease: ExtensionToolLease | undefined,
      revoked?: Pick<ExtensionToolLease, 'binding' | 'generation'>,
    ) => Promise<void>,
  ): void;
  inspect(): ThreadToolPreparation[];
  close(): void;
}
export type ExtensionToolPreparer = (
  run: ExtensionToolRun & { branchId: string },
  required: ExtensionToolBinding[],
  signal: AbortSignal,
) => Promise<ExtensionToolScope>;
export const extensionToolSlot = (binding: ExtensionToolBinding) =>
  `${binding.serviceId}@${binding.serviceVersion}`;
export function createExtensionTools(
  options: ExtensionToolOwnerOptions,
): ExtensionToolPreparer {
  return async (run, required, signal) => {
    let preparedOptions = options.prepareConfiguration
      ? { ...options, configurationIdentity: await options.prepareConfiguration(run, required) } : options;
    try {
    const runtime = options.runtime,
      initial: ExtensionToolLease[] = [],
      states = new Map<string, ThreadToolPreparation>(),
      tokens = new Map<string, string>();
    let closed = false,
      publish:
        | ((
            slot: string,
            lease: ExtensionToolLease | undefined,
            revoked?: Pick<ExtensionToolLease, 'binding' | 'generation'>,
          ) => Promise<void>)
        | undefined;
    const watches = new Map<string, () => void>();
    const delivered = new Map<string, ExtensionToolLease>();
    const dormant = !run.source && !run.fixed && run.lazyWorkLocation != null && run.deferredProcessAvailable === true;
    const scriptCandidate = (descriptor: VarinExtensionServiceProvision) =>
      dormant && isScriptService(descriptor.id, descriptor.version);
    const enabled = (descriptor: VarinExtensionServiceProvision) =>
      preparedOptions.configurationIdentity?.enabled?.(descriptor) !== false;
    const routingScope = {
      threadId: run.threadId, branchId: run.branchId, sourceRunId: run.runId,
      ...(run.projectId ? { projectId: run.projectId } : {}),
    };
    const services = (state: VarinExtensionHostStateSnapshot) => {
      const entries = new Map<
        string,
        {
          id: string;
          version: number;
          declarations: VarinExtensionServiceProvision[];
        }
      >();
      for (const extension of state.catalog.extensions)
        if (extension.desired.enabled && varinHostActivation(extension))
          for (const descriptor of extension.manifest.provides?.services ?? [])
            if (descriptor.tool && (run.toolNames === undefined || run.toolNames.includes(descriptor.tool.name))
              && (extension.source.kind !== 'builtin' || !compatibilityOnlyTool(descriptor))) {
              const slot = `${descriptor.id}@${descriptor.version}`,
                entry = entries.get(slot) ?? {
                  id: descriptor.id,
                  version: descriptor.version,
                  declarations: [],
                };
              entry.declarations.push(descriptor);
              entries.set(slot, entry);
            }
      return entries;
    };
    const watch = (slot: string, retained: ExtensionToolLease) => {
      watches.get(slot)?.();
      const revoked = retained.revocationSignal;
      const onRevoke = () => {
        if (!closed) {
          tokens.delete(slot);
          states.set(slot, {
            serviceId: retained.binding.serviceId,
            version: retained.binding.serviceVersion,
            declarations: [],
            status: 'unavailable',
            error: 'extension_tool_revoked',
          });
          void publish?.(slot, undefined, retained).catch(() => undefined);
        }
      };
      revoked.addEventListener('abort', onRevoke, { once: true });
      watches.set(slot, () => revoked.removeEventListener('abort', onRevoke));
      if (revoked.aborted) onRevoke();
    };
    const requireDeclaredSource = (id: string, declarations: readonly VarinExtensionServiceProvision[]) => {
      // Metadata suffices if no declared provider in the slot can use this Source.
      // A mixed slot still resolves its exact route and validates that descriptor.
      if (declarations.length && declarations.every(descriptor => !scriptCandidate(descriptor) && !sourceAvailable(descriptor.tool?.requirements, run)))
        requireToolSource(id, declarations[0]!.tool?.requirements, run);
    };
    const retainSelected = async (id: string, selected: HostServiceBinding, candidateOptions: ExtensionToolOwnerOptions) => {
      try {
        signal.throwIfAborted();
        if (!scriptCandidate(selected.descriptor) || runtime.services.getSnapshot().providers.find(provider => provider.providerId === selected.providerId)?.extensionId !== VARIN_BUILTIN_SCRIPT_EXTENSION_ID)
          requireToolSource(id, selected.descriptor.tool?.requirements, run);
        if (candidateOptions.configurationIdentity?.enabled?.(selected.descriptor) === false)
          throw new ExtensionToolConfigurationError(id, 'Tool is disabled by its configuration');
        return await retainExtensionTool(candidateOptions, selected, undefined, run.workFocus);
      } catch (error) { selected.release(); throw error; }
    };
    const prepare = async (
      id: string,
      version: number,
      routingRevision: number,
      declarations: readonly VarinExtensionServiceProvision[],
    ) => {
      requireDeclaredSource(id, declarations);
      const candidateOptions = preparedOptions;
      const releasePreparation = candidateOptions.configurationIdentity?.retainPreparation?.();
      try {
        const selected = await runtime.prepareService(
          { serviceId: id, version, method: 'execute', args: [], routing: routingScope },
          { expectedRoutingRevision: routingRevision, signal },
        );
        return await retainSelected(id, selected, candidateOptions);
      } finally { releasePreparation?.(); }
    };
    const snapshot = await runtime.state();
    signal.throwIfAborted();
    const declaredSlots = services(snapshot);
    if (
      !snapshot.catalog.authoritative ||
      (!required.length && !snapshot.routing.authoritative)
    )
      throw new Error('extension_tool_catalog_unavailable');
    try {
      for (const binding of required) {
        const originalDormantScript = binding.extensionId === VARIN_BUILTIN_SCRIPT_EXTENSION_ID
          && binding.configurationIdentity === DORMANT_SCRIPT_IDENTITY
          && isScriptService(binding.serviceId, binding.serviceVersion)
          && run.lazyWorkLocation != null && run.deferredProcessAvailable;
        if (!originalDormantScript) requireToolSource(binding.serviceId, binding.tool.requirements, run);
        initial.push(await restoreExtensionTool(preparedOptions, binding, routingScope, signal));
        signal.throwIfAborted();
      }
      if (!required.length && !run.fixed) {
        const candidates: Array<{ serviceId: string; version: number; declarations: VarinExtensionServiceProvision[] }> = [];
        const unavailable = (serviceId: string, version: number, declarations: VarinExtensionServiceProvision[], error: unknown) => {
          states.set(`${serviceId}@${version}`, { serviceId, version, declarations, status: 'unavailable',
            error: error instanceof ExtensionToolConfigurationError || error instanceof ExtensionToolSourceError ? error.message : 'extension_tool_preparation_failed' });
        };
        for (const { id, version, declarations } of declaredSlots.values()) {
          try {
            if (declarations.every(descriptor => !enabled(descriptor))) continue;
            requireDeclaredSource(id, declarations);
            candidates.push({ serviceId: id, version, declarations });
          } catch (error) { unavailable(id, version, declarations, error); }
        }
        if (candidates.length) {
          let releasePreparation: (() => void) | undefined;
          try {
            releasePreparation = preparedOptions.configurationIdentity?.retainPreparation?.();
            // The first model request gets a complete directory. Live updates
            // can still prepare unrelated changes independently.
            const selected = await runtime.prepareDirectoryServices(candidates, routingScope, snapshot, signal);
            for (const [index, candidate] of candidates.entries()) {
              const { serviceId, version, declarations } = candidate, result = selected[index]!;
              try {
                if (result.status === 'rejected') throw result.reason;
                initial.push(await retainSelected(serviceId, result.value, preparedOptions));
              } catch (error) { unavailable(serviceId, version, declarations, error); }
            }
          } catch (error) {
            signal.throwIfAborted();
            for (const { serviceId, version, declarations } of candidates) unavailable(serviceId, version, declarations, error);
          } finally { releasePreparation?.(); }
        }
      }
      signal.throwIfAborted();
    } catch (error) {
      for (const retained of initial) retained.lease.release();
      throw error;
    }
    const tokenFor = async (state: VarinExtensionHostStateSnapshot, id: string, version: number): Promise<string> => {
      try {
        const resolved = runtime.resolveServiceCompositionsAtSnapshot(state, { serviceId: id, version, method: 'execute', args: [], routing: routingScope },
          { signal, expectedRoutingRevision: state.routing.document.revision });
        return canonical(resolved.services.map(service => ({ provider: service.providerKey, graph: service.composition.root, descriptor: service.descriptor,
          configuration: preparedOptions.configurationIdentity?.(service.descriptor) ?? null })));
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof HostCompositionPreparationRequiredError) return canonical({ needsPreparation: error.extensionId,
          routing: state.routing.document, declarations: state.catalog.extensions.map(entry => [entry.manifest.id, entry.integrity, entry.desired.enabled, entry.manifest.requires, entry.capabilityGrants]) });
        return `unavailable:${error instanceof Error ? error.message : String(error)}`;
      }
    };
    for (const retained of initial) {
      const slot = extensionToolSlot(retained.binding);
      if (!required.length) {
        const binding = retained.binding;
        const descriptor = retained.declaration;
        if (descriptor) tokens.set(slot, canonical([{ provider: binding.providerKey, graph: binding.composition.root,
          descriptor, configuration: binding.configurationIdentity }]));
      }
      states.set(slot, {
        serviceId: retained.binding.serviceId,
        version: retained.binding.serviceVersion,
        declarations: declaredSlots.get(slot)?.declarations ?? [],
        status: 'ready',
        prepared: retained.binding,
      });
      delivered.set(slot, retained);
    }
    let seenRevision = snapshot?.revision ?? 0;
    const refreshOnce = async () => {
      if (run.fixed) return;
      if (options.prepareConfiguration) {
        const configurationIdentity = await options.prepareConfiguration(run, []);
        if (closed || signal.aborted) { configurationIdentity.release?.(); return; }
        const previous = preparedOptions.configurationIdentity;
        preparedOptions = { ...options, configurationIdentity }; previous?.release?.();
      }
      const current = await runtime.state();
      if (
        closed ||
        signal.aborted ||
        !current.catalog.authoritative ||
        !current.routing.authoritative ||
        current.revision < seenRevision
      )
        return;
      seenRevision = current.revision;
      for (const [slot, entry] of services(current)) {
        if (entry.declarations.every(descriptor => !enabled(descriptor))) {
          tokens.delete(slot); states.delete(slot);
          const previous = delivered.get(slot);
          if (previous && publish) { await publish(slot, undefined, previous); delivered.delete(slot); watches.get(slot)?.(); watches.delete(slot); }
          continue;
        }
        const token = await tokenFor(current, entry.id, entry.version);
        if (tokens.get(slot) === token) continue;
        tokens.set(slot, token);
        states.set(slot, {
          serviceId: entry.id,
          version: entry.version,
          declarations: entry.declarations,
          status: 'preparing',
        });
        void prepare(entry.id, entry.version, current.routing.document.revision, entry.declarations)
          .then(async (retained) => {
            if (closed || signal.aborted || tokens.get(slot) !== token) {
              retained.lease.release();
              return;
            }
            states.set(slot, {
              serviceId: entry.id,
              version: entry.version,
              declarations: entry.declarations,
              status: 'ready',
              prepared: retained.binding,
            });
            // A failed candidate leaves the former callable owner intact. Only original revocation withdraws it.
            if (publish) {
              await publish(slot, retained);
              // The publication, rather than a newer preparation token, owns this handoff.
              // Successful callbacks follow the same short publication chain in admission order.
              if (!closed) watch(slot, retained);
              delivered.set(slot, retained);
            } else retained.lease.release();
          })
          .catch((error: unknown) => {
            if (!closed && tokens.get(slot) === token)
              states.set(slot, {
                serviceId: entry.id,
                version: entry.version,
                declarations: entry.declarations,
                status: 'unavailable',
                error: error instanceof ExtensionToolConfigurationError || error instanceof ExtensionToolSourceError ? error.message : 'extension_tool_preparation_failed',
              });
          });
      }
    };
    let refreshing: Promise<void> | undefined;
    let refreshPending = false;
    const refresh = (): Promise<void> => {
      refreshPending = true;
      return refreshing ??= (async () => {
        while (refreshPending && !closed) { refreshPending = false; await refreshOnce(); }
      })().finally(() => {
        refreshing = undefined;
        // A newer configuration/catalog notification can arrive while the old
        // snapshot read is rejecting (or after its last loop check). Its pending
        // read belongs to that notification, not to the failed snapshot. Drain
        // it after releasing the old flight; never retry without a new event.
        if (refreshPending && !closed) void refresh().catch(() => undefined);
      });
    };
    let unsubscribe: () => void;
    try {
      unsubscribe = run.fixed
        ? () => undefined
        : runtime.subscribe(() => {
            if (publish) void refresh().catch(() => undefined);
          });
    } catch (error) {
      for (const retained of initial) retained.lease.release();
      throw error;
    }
    const unsubscribeConfiguration = run.fixed ? () => {} : options.subscribeConfiguration?.(() => {
      if (publish) void refresh().catch(() => undefined);
    }) ?? (() => {});
    const close = () => {
      if (closed) return;
      closed = true;
      preparedOptions.configurationIdentity?.release?.();
      unsubscribe();
      unsubscribeConfiguration();
      for (const unwatch of watches.values()) unwatch();
      watches.clear();
      signal.removeEventListener('abort', close);
    };
    signal.addEventListener('abort', close, { once: true });
    if (signal.aborted) {
      close();
      for (const retained of initial) retained.lease.release();
      signal.throwIfAborted();
    }
    return {
      initial,
      start(callback) {
        if (closed) return;
        publish = callback;
        for (const retained of initial)
          watch(extensionToolSlot(retained.binding), retained);
        void refresh().catch(() => undefined);
      },
      inspect: () => [...states.values()].map((v) => structuredClone(v)),
      close,
    };
    } catch (error) { preparedOptions.configurationIdentity?.release?.(); throw error; }
  };
}
