import React from 'react';
import type { Attachment } from '@varin/protocol';
import type { ChatSessionEntry, ChatToolCall, ChatToolExecutionState } from './types';
import { invocationData, invocationGateway, invocationOperationId, presentInvocation, toolRecord, toolText } from './toolInvocation';

export interface ToolTargets {
  processes: Map<string, string>; children: Map<string, string>; threads: Map<string, string>; files: Map<string, string>;
  deliveries: Map<string, Attachment | null>;
}
export function deliveredFile(targets: ToolTargets | null, run: string | null | undefined, path: string, deliveryOnly?: boolean) {
  const files = targets?.deliveries;
  if (!files?.size) return;
  if (files.has(path)) return files.get(path);
  if (!run) return;
  const key = JSON.stringify([run, path]);
  if (files.has(key)) return files.get(key);
  if (deliveryOnly && path.startsWith('/')) return files.get(JSON.stringify([run, path.split('/').pop()]));
}
export const ToolTargetContext = React.createContext<ToolTargets | null>(null);
export const useToolTargets = () => React.useContext(ToolTargetContext);
export const processCommand = (args: Record<string, unknown>) => [toolText(args.command),
  ...(Array.isArray(args.args) ? args.args.filter((value): value is string => typeof value === 'string') : [])].filter(Boolean).join(' ');

/** Resolve human-readable targets from already loaded calls. No extra history reads or global cache. */
export function collectToolTargets(entries: readonly ChatSessionEntry[], executions: Record<string, ChatToolExecutionState>): ToolTargets {
  const files = new Map<string, string>();
  const deliveries = new Map<string, Attachment | null>();
  const targets: ToolTargets = { processes: new Map(), children: new Map(), threads: new Map(), files, deliveries };
  const receipts = new Map(entries.flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult'
    ? [[entry.message.toolCallId, { message: entry.message, runId: entry.runId }] as const] : []));
  const add = (original: ChatToolCall, execution?: ChatToolExecutionState) => {
    const call = presentInvocation(original), args = toolRecord(call.arguments);
    const result = receipts.get(call.id);
    const receipt = result?.message.details ?? execution?.result;
    if (call.name === 'deliver_file' && result && !result.message.isError) {
      for (const file of result.message.attachments ?? []) {
        deliveries.set(file.ref, file);
        if (file.modelRef) deliveries.set(file.modelRef, file);
        if (!result.runId) continue;
        for (const alias of [file.filename, args.path, args.ref]) {
          if (typeof alias !== 'string' || !alias) continue;
          const key = JSON.stringify([result.runId, alias]);
          const previous = deliveries.get(key);
          deliveries.set(key, previous === undefined || previous?.ref === file.ref ? file : null);
        }
      }
    }
    const data = toolRecord(invocationData(receipt, call));
    if (['file_read', 'file_write', 'file_edit'].includes(call.name) && typeof data.ref === 'string' && typeof data.path === 'string') files.set(data.ref, data.path);
    const id = invocationGateway(receipt, call)?.operationId ?? invocationOperationId(call, execution);
    if (call.name === 'process_spawn') {
      const command = processCommand(args);
      if (command) for (const key of [id, toolText(data.processId), toolText(toolRecord(data.process).processId)]) if (key) targets.processes.set(key, command);
    }
    if (call.name === 'dispatch') {
      const name = toolText(args.name) || toolText(args.task);
      if (id && name) targets.children.set(id, name);
      if (typeof data.threadId === 'string' && name) targets.threads.set(data.threadId, name);
    }
    const child = execution?.child?.task, delegated = execution?.child?.execution;
    if (id && child?.name) targets.children.set(id, child.name);
    if (delegated?.name) targets.children.set(delegated.execution_id, delegated.name);
    if (child?.name && child.child_thread_id) targets.threads.set(child.child_thread_id, child.name);
    if (call.name === 'threads' && Array.isArray(data.members)) for (const item of data.members) {
      const member = toolRecord(item);
      if (typeof member.threadId === 'string' && typeof member.name === 'string') targets.threads.set(member.threadId, member.name);
    }
  };
  for (const entry of entries) if (entry.type === 'message' && entry.message.role === 'assistant') {
    for (const content of entry.message.content) if (content.type === 'toolCall') add(content, executions[content.id]);
  }
  for (const execution of Object.values(executions)) add({ type: 'toolCall', id: execution.toolCallId,
    name: execution.name, arguments: execution.args ?? {} }, execution);
  return targets;
}

