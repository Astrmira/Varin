import { randomUUID } from 'node:crypto';
import { HostToolAdmissionError } from './tool-admission.js';
import type { KernelClient } from './kernel-client.js';
import type { Operation } from './protocol.generated.js';
import type { HostToolCall } from './protocol.generated.js';
import type { PermissionRule, PermissionSubject } from '@varin/protocol';
import type { PermissionSettingsRevision } from './tool-invocation.js';
import type { ExternalPermissionDecision } from '@varin/application-client';

export interface PermissionTarget { name: string; arguments: Record<string, unknown>; subjects?: PermissionSubject[] }
export interface PersistentPermissionScope {
  tool: string;
  scope: 'tool' | 'targets';
  available: boolean;
  targets?: { tool: string; authority?: string; label?: string; match?: PermissionRule['match'] }[];
}
export interface PermissionPersistence {
  prepare(runId: string, target: PermissionTarget): Promise<PersistentPermissionScope>;
  save(runId: string, target: PermissionTarget, signal: AbortSignal): Promise<{ rules: PermissionRule | PermissionRule[]; settingsRevision?: PermissionSettingsRevision }>;
}

export interface PermissionScope {
  ownerReference: string;
  ownerGeneration: number;
  toolSchemaVersion: string;
  policyGeneration: string;
  reason: string;
  confirmation?: 'always';
  delivery?: import('./deferred-effect-input.js').DeliveryReview;
  persistent?: PersistentPermissionScope;
}
interface Pending {
  permissionId: string;
  decide: (decision: 'allow_once' | 'deny') => void;
  runId: string;
  target?: PermissionTarget;
  persistent?: PersistentPermissionScope;
  signal: AbortSignal;
  persistedRule?: PermissionRule | PermissionRule[];
  settingsRevision?: PermissionSettingsRevision;
  flight?: Promise<Operation>;
  choice?: string;
  harness?: true;
}
/** Only a live rendezvous, not a policy/grants store. Rust owns the Operation and decision.
 * A closed owner, cancelled call or restart drops this rendezvous and never implies consent.
 */
export class PermissionService {
  private readonly pending = new Map<string, Pending>();
  private persistence?: PermissionPersistence;
  constructor(private readonly kernel: KernelClient) {}
  setPersistence(persistence: PermissionPersistence) { this.persistence = persistence; }

  async authorize(call: HostToolCall, scope: PermissionScope, signal: AbortSignal, target?: PermissionTarget): Promise<PermissionSettingsRevision | undefined> {
    if (signal.aborted || this.pending.has(call.operationId)) throw new HostToolAdmissionError('permission_not_available');
    const permissionId = randomUUID();
    const exactCall = structuredClone(call);
    const exactScope = structuredClone(scope);
    const exactTarget = target && structuredClone(target);
    if (exactScope.confirmation === 'always') delete exactScope.persistent;
    if (this.persistence && exactTarget && exactScope.confirmation !== 'always') {
      try { exactScope.persistent = await this.persistence.prepare(call.runId, exactTarget); }
      catch { exactScope.persistent = { tool: exactTarget.name, scope: 'tool', available: false }; }
    }
    signal.throwIfAborted();
    let fail!: (error: Error) => void;
    const decision = new Promise<'allow_once' | 'deny'>((resolve, reject) => {
      fail = reject;
      this.pending.set(call.operationId, { permissionId, decide: resolve, runId: exactCall.runId, ...(exactTarget ? { target: exactTarget } : {}), ...(exactScope.persistent ? { persistent: exactScope.persistent } : {}), signal });
    });
    // A cancellation during the open transaction must not become an unhandled rejection.
    void decision.catch(() => undefined);
    const abort = () => fail(new HostToolAdmissionError('permission_cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    const unsubscribe = this.kernel.subscribeExit(() => fail(new HostToolAdmissionError('permission_owner_closed')));
    try {
      if (signal.aborted) throw new HostToolAdmissionError('permission_cancelled');
      await this.kernel.agentRuntimeRequest('runtime.permission.open', { operationId: call.operationId, permissionId, call: exactCall, scope: exactScope }, signal);
      if (await decision !== 'allow_once' || signal.aborted) throw new HostToolAdmissionError('permission_denied');
      await this.kernel.agentRuntimeRequest('runtime.permission.consume', { operationId: call.operationId, permissionId, call: exactCall, scope: exactScope }, signal);
      if (signal.aborted) throw new HostToolAdmissionError('permission_cancelled');
      return this.pending.get(call.operationId)?.settingsRevision;
    } finally {
      if (this.pending.get(call.operationId)?.permissionId === permissionId) this.pending.delete(call.operationId);
      signal.removeEventListener('abort', abort);
      unsubscribe();
    }
  }

  /** Called only after the authenticated thread route has checked thread/branch ownership. */
  async decide(operationId: string, permissionId: string, decision: ExternalPermissionDecision, optionId?: string): Promise<Operation> {
    const pending = this.pending.get(operationId);
    if (!pending || pending.permissionId !== permissionId) {
      const original = await this.kernel.agentRuntimeRequest<Operation, 'runtime.operation.inspect'>('runtime.operation.inspect', { operationId });
      const record = original.result?.kind === 'control' ? (original.result.value as { permission?: { id?: string; decision?: string; option_id?: string; persisted_rule?: unknown } })?.permission : undefined;
      if (record?.id === permissionId && record.option_id === optionId &&
        (optionId !== undefined ? record.decision === decision
          : record.decision === (decision === 'allow_always' ? 'allow_once' : decision) &&
            (decision !== 'allow_always' || record.persisted_rule))) return original;
      throw new HostToolAdmissionError('permission_expired');
    }
    if (Boolean(pending.harness) !== (optionId !== undefined) || !pending.harness && decision === 'select')
      throw new HostToolAdmissionError('permission_not_available');
    const choice = JSON.stringify([decision, optionId]);
    if (pending.flight) {
      if (pending.choice !== choice) throw new HostToolAdmissionError('permission_decision_in_progress');
      return pending.flight;
    }
    pending.choice = choice;
    const decide = async () => {
      if (decision === 'allow_always' && !pending.harness) {
        if (!this.persistence || !pending.target || !pending.persistent?.available) throw new HostToolAdmissionError('permission_persistence_unavailable');
        if (!pending.persistedRule) {
          const original = await this.kernel.agentRuntimeRequest<Operation, 'runtime.operation.inspect'>('runtime.operation.inspect', { operationId }, pending.signal);
          const permission = original.result?.kind === 'control' ? (original.result.value as { permission?: { id?: string; decision?: string | null } })?.permission : undefined;
          if (original.phase !== 'waiting' || original.cancel_requested || permission?.id !== permissionId || permission.decision !== null)
            throw new HostToolAdmissionError('permission_expired');
          const saved = await this.persistence.save(pending.runId, pending.target, pending.signal);
          pending.persistedRule = saved.rules;
          if (saved.settingsRevision) pending.settingsRevision = saved.settingsRevision;
        }
      }
      if (this.pending.get(operationId) !== pending || pending.signal.aborted) {
        throw new HostToolAdmissionError(pending.persistedRule ? 'permission_persisted_request_expired' : 'permission_expired');
      }
      const selected = decision === 'allow_always' && !pending.harness ? 'allow_once' : decision;
      const operation = await this.kernel.agentRuntimeRequest<Operation, 'runtime.permission.decide'>('runtime.permission.decide', {
        operationId, permissionId, decision: selected, ...(optionId === undefined ? {} : { optionId }),
        ...(pending.persistedRule ? { persistedRule: pending.persistedRule } : {}),
      });
      if (this.pending.get(operationId) === pending) pending.decide(selected === 'deny' ? 'deny' : 'allow_once');
      return operation;
    };
    pending.flight = decide();
    try { return await pending.flight; }
    catch (error) {
      if (pending.persistedRule && !(error instanceof HostToolAdmissionError && error.code === 'permission_persisted_request_expired'))
        throw new HostToolAdmissionError('permission_persisted_decision_unconfirmed');
      throw error;
    } finally { delete pending.flight; delete pending.choice; }
  }

  async requestHarnessDecision(runId: string, signal: AbortSignal, owner: {
    open(operationId: string, permissionId: string): Promise<void>;
    settle(operationId: string, permissionId: string): Promise<{ optionId: string | null }>;
  }): Promise<string | null> {
    if (signal.aborted) return null;
    const operationId = 'harness:permission:' + randomUUID();
    const permissionId = randomUUID();
    let stop!: () => void;
    const answer = new Promise<'allow_once' | 'deny'>(resolve => {
      stop = () => resolve('deny');
      this.pending.set(operationId, { permissionId, decide: resolve, runId, signal, harness: true });
    });
    signal.addEventListener('abort', stop, { once: true });
    const release = this.kernel.subscribeExit(stop);
    try {
      await owner.open(operationId, permissionId);
      await answer;
      const result = await owner.settle(operationId, permissionId);
      return signal.aborted ? null : result.optionId;
    } finally {
      release();
      signal.removeEventListener('abort', stop);
      this.pending.delete(operationId);
    }
  }
}
const services = new WeakMap<KernelClient, PermissionService>();
export function permissionService(kernel: KernelClient): PermissionService {
  let service = services.get(kernel);
  if (!service) { service = new PermissionService(kernel); services.set(kernel, service); }
  return service;
}
