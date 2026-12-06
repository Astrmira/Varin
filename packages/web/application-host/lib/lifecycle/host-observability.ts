import type { Express, Request, RequestHandler } from 'express';

export const HOST_METRICS_PATH = '/api/system/metrics';
export const SUPERVISOR_METRICS_PATH = '/api/system/supervisor/metrics';
export const OPENMETRICS_CONTENT_TYPE = 'application/openmetrics-text; version=1.0.0; charset=utf-8';

const buckets = [0.005, 0.025, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120];
type SampleLabels = Record<string, string>;
type Operation = 'startup' | 'shutdown' | 'wake' | 'park' | 'inbox_replay' | 'resource_acquire' | 'resource_prepare' | 'resource_retire';
type Outcome = 'success' | 'failed' | 'cancelled' | 'deferred';
type ProcessRole = 'host' | 'supervisor' | 'resource_provider';
type Gauge = { name: string; help: string; values: Record<string, number>; label: string };
type StartupPhase = 'configuration' | 'kernel' | 'assembly' | 'listeners' | 'calendar';
interface HostMetricsState {
  ready: boolean;
  observations: number;
  admission?: { queued: number; localComputeActive: number };
  provider: { preparing: number; active: number; releasing: number } | null;
}

export interface ModelObservation {
  family: string;
  outcome: 'success' | 'failed' | 'cancelled';
  durationMs: number;
  firstOutputMs: number | null;
  reason?: string;
}

const labelsOf = (labels: SampleLabels): string =>
  Object.entries(labels).map(([name, value]) => name + '="' + value.replace(/[\\"\n]/gu, char => char === '\n' ? '\\n' : '\\' + char) + '"').join(',');

class DurationHistogram {
  private readonly series = new Map<string, { count: number; sum: number; buckets: number[] }>();

  constructor(private readonly name: string, private readonly help: string) {}

  observe(labels: SampleLabels, ms: number): void {
    const key = labelsOf(labels);
    let values = this.series.get(key);
    if (!values) {
      values = { count: 0, sum: 0, buckets: buckets.map(() => 0) };
      this.series.set(key, values);
    }
    const seconds = ms / 1000;
    const bucket = buckets.findIndex(bound => seconds <= bound);
    if (bucket !== -1) values.buckets[bucket]!++;
    values.count++;
    values.sum += seconds;
  }

  append(lines: string[]): void {
    if (!this.series.size) return;
    lines.push('# TYPE ' + this.name + ' histogram', '# UNIT ' + this.name + ' seconds', '# HELP ' + this.name + ' ' + this.help);
    for (const [labels, values] of this.series) {
      let cumulative = 0;
      buckets.forEach((bound, index) => {
        cumulative += values.buckets[index]!;
        const le = Number.isInteger(bound) ? bound.toFixed(1) : String(bound);
        lines.push(`${this.name}_bucket{${labels},le="${le}"} ${cumulative}`);
      });
      lines.push(`${this.name}_bucket{${labels},le="+Inf"} ${values.count}`,
        `${this.name}_sum{${labels}} ${values.sum}`, `${this.name}_count{${labels}} ${values.count}`);
    }
  }
}

/** Only fixed stages, protocol names and categories may become labels. Neither
 * a scrape nor a log record consumes a request body or a provider error message. */
export class HostObservability {
  private readonly operation = new DurationHistogram('varin_operation_duration_seconds', 'Elapsed time for Varin operational phases.');
  private readonly modelDuration = new DurationHistogram('varin_model_request_duration_seconds', 'Elapsed time per native model generation attempt.');
  private readonly modelFirstOutput = new DurationHistogram('varin_model_first_output_seconds', 'Time to the first nonempty text, reasoning or tool arguments in a native generation attempt.');
  private readonly kernelDuration = new DurationHistogram('varin_kernel_request_duration_seconds', 'Host to kernel round trip after admission.');
  private readonly kernelQueue = new DurationHistogram('varin_kernel_queue_duration_seconds', 'Time spent waiting for Host to kernel admission.');
  private readonly startTime = Date.now() / 1000;

  constructor(private readonly role: ProcessRole, private readonly write: (line: string) => void = line => console.log(line)) {}

  static fromEnvironment(role: ProcessRole, env: NodeJS.ProcessEnv = process.env): HostObservability | undefined {
    return env.VARIN_HOST_OBSERVABILITY === '1' ? new HostObservability(role) : undefined;
  }

  private log(event: string, fields: Record<string, string | number | null>): void {
    this.write(JSON.stringify({ time: new Date().toISOString(), component: this.role, pid: process.pid, event, ...fields }));
  }

  record(operation: Operation, stage: string, outcome: Outcome, startedAt: number, reason?: string): void {
    const durationMs = Math.round(performance.now() - startedAt);
    if (this.role !== 'resource_provider') this.operation.observe({ operation, stage, outcome }, durationMs);
    this.log(operation, { stage, outcome, durationMs, ...(reason && { reason }) });
  }

  startup() {
    const startedAt = performance.now();
    let phase: StartupPhase | undefined = 'configuration';
    let phaseStartedAt = startedAt;
    return {
      enter: (next: StartupPhase) => {
        if (phase) this.record('startup', phase, 'success', phaseStartedAt);
        phase = next;
        phaseStartedAt = performance.now();
      },
      ready: () => this.record('startup', 'ready', 'success', startedAt),
      finish: (outcome: 'success' | 'failed') => {
        if (phase) this.record('startup', phase, outcome, phaseStartedAt);
        phase = undefined;
      },
    };
  }

  model(sample: ModelObservation): void {
    const labels = { provider_family: sample.family, outcome: sample.outcome };
    this.modelDuration.observe(labels, sample.durationMs);
    if (sample.firstOutputMs !== null) this.modelFirstOutput.observe(labels, sample.firstOutputMs);
    this.log('model_request', { ...sample });
  }

  kernelRequest(domain: string, waitMs: number, roundTripMs: number | undefined, disconnected: boolean): void {
    this.kernelQueue.observe({ domain }, waitMs);
    if (roundTripMs !== undefined) this.kernelDuration.observe({ domain, outcome: disconnected ? 'disconnected' : 'settled' }, roundTripMs);
  }

  render(gauges: readonly Gauge[]): string {
    const lines = [
      '# TYPE varin_observer_start_time_seconds gauge',
      '# UNIT varin_observer_start_time_seconds seconds',
      '# HELP varin_observer_start_time_seconds Unix time when this metrics collector started.',
      `varin_observer_start_time_seconds ${this.startTime}`,
      '# TYPE varin_observer_resident_memory_bytes gauge',
      '# UNIT varin_observer_resident_memory_bytes bytes',
      '# HELP varin_observer_resident_memory_bytes Resident memory of the process serving these metrics.',
      `varin_observer_resident_memory_bytes ${process.memoryUsage.rss()}`,
    ];
    for (const metric of [this.operation, this.modelDuration, this.modelFirstOutput, this.kernelQueue, this.kernelDuration]) metric.append(lines);
    for (const gauge of gauges) {
      lines.push('# TYPE ' + gauge.name + ' gauge', '# HELP ' + gauge.name + ' ' + gauge.help);
      for (const [state, count] of Object.entries(gauge.values))
        lines.push(`${gauge.name}{${labelsOf({ [gauge.label]: state })}} ${count}`);
    }
    return lines.join('\n') + '\n# EOF\n';
  }
}

export function registerHostMetricsRoute(
  app: Express,
  telemetry: HostObservability,
  requireAuth: RequestHandler,
  authorize: (request: Request) => Promise<boolean>,
  state: () => Promise<HostMetricsState>,
): void {
  app.get(HOST_METRICS_PATH, (_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  }, requireAuth, async (request, response) => {
    try {
      if (!await authorize(request)) { response.status(403).json({ code: 'host-owner-required' }); return; }
      const { ready, observations, admission, provider } = await state();
      const body = telemetry.render([
        { name: 'varin_host_ready', help: 'Whether the Host and its kernel accept work.', label: 'component', values: { host: Number(ready) } },
        { name: 'varin_host_observations', help: 'Open Host observation streams.', label: 'state', values: { open: observations } },
        ...(admission ? [{ name: 'varin_host_admissions', help: 'Native execution admission backlog and active local compute.',
          label: 'state', values: { queued: admission.queued, local_compute_active: admission.localComputeActive } }] : []),
        ...(provider ? [{ name: 'varin_host_provider_allocations', help: 'Provider allocations held by the Host.', label: 'state',
          values: { preparing: provider.preparing, active: provider.active, releasing: provider.releasing } }] : []),
      ]);
      response.setHeader('Content-Type', OPENMETRICS_CONTENT_TYPE);
      response.end(body);
    } catch {
      response.status(503).json({ code: 'host-metrics-unavailable' });
    }
  });
}
