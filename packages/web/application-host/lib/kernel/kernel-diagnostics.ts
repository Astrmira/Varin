import type { ModelObservation } from '../lifecycle/host-observability.js';

export interface KernelTransportDiagnostic {
  stage: string;
  kind: string;
  osError: number | null;
  reason: string | null;
}
const prefix = '[VarinKernelTransport] ';
const modelPrefix = '[VarinModelObservation] ';
const stages = new Set(['control-read', 'control-write', 'data-read', 'data-write', 'body-encode', 'body-announce', 'body-decode']);
const modelFamilies = new Set(['anthropic-messages', 'azure-openai-responses', 'bedrock-converse-stream',
  'google-generative-ai', 'mistral-conversations', 'openai-codex-responses', 'openai-completions',
  'openai-responses', 'pi-messages', 'custom']);
const modelReasons = new Set(['transport_error', 'transport_setup', 'stream_interrupted', 'invalid_content_type',
  'provider_panicked', 'provider_tool_rejected', 'model_adapter_revoked', 'credential_channel_closed', 'provider_error']);

function modelObservation(value: Record<string, unknown>): ModelObservation | undefined {
  const { family, outcome, durationMs, firstOutputMs, reason } = value;
  if (typeof family !== 'string' || !modelFamilies.has(family)
    || outcome !== 'success' && outcome !== 'failed' && outcome !== 'cancelled'
    || typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0
    || firstOutputMs !== null && (typeof firstOutputMs !== 'number' || !Number.isSafeInteger(firstOutputMs)
      || firstOutputMs < 0 || firstOutputMs > durationMs)
    || (outcome === 'failed'
      ? typeof reason !== 'string' || !modelReasons.has(reason) && !/^http_[345]\d{2}$/u.test(reason)
      : reason !== null)) return undefined;
  return { family, outcome, durationMs, firstOutputMs, ...(typeof reason === 'string' && { reason }) };
}

/** Keep only the native kernel's content-free diagnostic contracts. */
export function kernelDiagnosticReader(emit: (diagnostic: KernelTransportDiagnostic) => void, emitModel?: (sample: ModelObservation) => void) {
  // Native stages, ErrorKind names, i32 OS codes and static protocol reasons
  // fit within this line. Unrelated stderr is discarded, including long lines.
  const lineCapacity = 512;
  let tail = '';
  let overflow = false;
  return (chunk: Buffer | string) => {
    const input = tail + chunk.toString();
    let offset = 0;
    for (let end = input.indexOf('\n'); end !== -1; end = input.indexOf('\n', offset)) {
      const line = input.slice(offset, end).replace(/\r$/, '');
      offset = end + 1;
      const discarded = overflow || line.length > lineCapacity;
      overflow = false;
      if (discarded) continue;
      const model = emitModel && line.startsWith(modelPrefix);
      if (!model && !line.startsWith(prefix)) continue;
      try {
        const raw: unknown = JSON.parse(line.slice(model ? modelPrefix.length : prefix.length));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const value = raw as Record<string, unknown>;
        if (model) {
          const sample = modelObservation(value);
          if (sample) emitModel(sample);
          continue;
        }
        if (Object.keys(value).length !== 4 || typeof value.stage !== 'string' || !stages.has(value.stage)
          || typeof value.kind !== 'string' || !/^[A-Z][A-Za-z]{0,31}$/.test(value.kind)
          || !(value.osError === null || Number.isSafeInteger(value.osError))
          || !(value.reason === null || typeof value.reason === 'string' && /^[A-Za-z ]{1,80}$/.test(value.reason))) continue;
        emit({ stage: value.stage, kind: value.kind, osError: value.osError as number | null, reason: value.reason as string | null });
      } catch { /* Unstructured diagnostics are not safe log material. */ }
    }
    const remaining = input.slice(offset);
    if (remaining.length > lineCapacity) { tail = ''; overflow = true; }
    else tail = remaining;
  };
}
