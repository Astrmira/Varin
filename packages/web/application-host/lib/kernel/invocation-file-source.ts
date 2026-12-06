import { isDeepStrictEqual } from 'node:util';
import type { AgentRuntimeClient } from './agent-runtime-client.js';
import type { KernelClient } from './kernel-client.js';
import type { InvocationFileSource } from './model-work-locations.js';
import { admitRunSourceAuthority, savedSourceLaunch, sourceToolSchemas } from './source-launch.js';
import type { LiveSourceResolver } from './live-source.js';
import type { LaunchSource } from './protocol.generated.js';
import type { ToolInvocationAuthority } from './tool-invocation.js';
import { isModelReference, object } from './model-references.js';

export function invocationLocation(authority: Partial<Pick<ToolInvocationAuthority, 'arguments' | 'resolvedArguments'>>) {
  const args = authority.resolvedArguments ?? authority.arguments;
  return object(args) && typeof args.location === 'string' ? args.location : undefined;
}

export async function admitFileSource(options: {
  kernel: KernelClient; runtime: AgentRuntimeClient; resolveLiveSource?: LiveSourceResolver;
}, runId: string, source: LaunchSource, operationId: string | undefined, signal?: AbortSignal) {
  const launch = await options.runtime.launch(runId, signal);
  if (!launch) throw new Error('The original file invocation is unavailable');
  return admitRunSourceAuthority(options.kernel, options.runtime,
    savedSourceLaunch(runId,source,sourceToolSchemas(launch.selection).map(tool => tool.name)),
    { ...(options.resolveLiveSource ? { resolveLiveSource: options.resolveLiveSource } : {}), allowMaterialization: false, ...(signal ? { signal } : {}),
      ...(operationId && !isDeepStrictEqual(launch.selection.source, source) ? { fileInvocation: { operationId, source } } : {}) });
}

export async function invocationFileSource(resolve: InvocationFileSource | undefined, authority: ToolInvocationAuthority,
  signal?: AbortSignal, reference?: string): Promise<LaunchSource> {
  if (!resolve) {
    if (!authority.source) throw new Error('The original file source is unavailable');
    return authority.source;
  }
  return resolve({ runId: authority.runId, threadId: authority.threadId, operationId: authority.operationId,
    originalSource: authority.source, location: invocationLocation(authority),
    reference: isModelReference(reference,'file') ? reference : undefined }, signal);
}
