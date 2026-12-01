import type { ComputerActor, ComputerElement, ComputerObservation, ComputerObserveParams } from '@varin/protocol';
import { HarnessServiceError } from '../harness/service-error.js';

type Owner = { key: string; actor: ComputerActor };
type Entry = { observation: ComputerObservation; owner: Owner | undefined };
const windowKey = ({ desktopId, app, windowHandle }: ComputerObservation) =>
  JSON.stringify([desktopId, app.pid, windowHandle]);
const elementKey = (element: ComputerElement) => element.nativeElementId ?? element.targetId ?? element.automationId;

/** A retained observation belongs to the original desktop and execution until released. */
export function createDesktopObservations(releaseElements: (desktopId: string, elements: ComputerElement[]) => void) {
  const desktops = new Map<string, Map<string, Entry>>();
  const entries = new Map<string, Entry>();
  const screenshots = new Map<string, string>();

  function release(desktopId: string, removed: ComputerObservation[], protectedObservations: ComputerObservation[] = []) {
    if (!removed.length) return;
    const retained = new Set<string>();
    for (const observation of [
      ...Array.from(desktops.get(desktopId)?.values() ?? [], entry => entry.observation), ...protectedObservations,
    ]) {
      for (const element of observation.elements) {
        const key = elementKey(element);
        if (key) retained.add(key);
      }
    }
    const elements = new Map<string, ComputerElement>();
    for (const { elements: removedElements } of removed) {
      for (const element of removedElements) {
        const key = elementKey(element);
        if (key && !retained.has(key)) elements.set(key, element);
      }
    }
    if (elements.size) releaseElements(desktopId, [...elements.values()]);
  }

  function remove(desktopId: string, matches: (owner: Owner | undefined) => boolean) {
    const desktop = desktops.get(desktopId);
    if (!desktop) return;
    const removed: ComputerObservation[] = [];
    for (const [id, { observation, owner }] of desktop) {
      if (!matches(owner)) continue;
      removed.push(observation);
      desktop.delete(id);
      entries.delete(id);
      const key = windowKey(observation);
      if (screenshots.get(key) === id) screenshots.delete(key);
    }
    if (!desktop.size) desktops.delete(desktopId);
    release(desktopId, removed);
  }

  function latest(desktopId: string, matches: (observation: ComputerObservation) => boolean) {
    let result: ComputerObservation | undefined;
    for (const { observation } of desktops.get(desktopId)?.values() ?? []) {
      if (matches(observation)) result = observation;
    }
    return result;
  }

  return {
    remember(observation: ComputerObservation, owner?: Owner) {
      const { id, desktopId } = observation;
      const original = entries.get(id);
      if (original && (original.observation.desktopId !== desktopId || original.owner?.key !== owner?.key)) {
        throw new HarnessServiceError('forbidden', 'Observation identity belongs to another desktop or execution');
      }
      const desktop = desktops.get(desktopId) ?? new Map<string, Entry>();
      const entry = { observation, owner };
      desktop.set(id, entry);
      entries.set(id, entry);
      desktops.set(desktopId, desktop);
      if (observation.screenshot) screenshots.set(windowKey(observation), id);
    },
    get: (desktopId: string, id: string) => desktops.get(desktopId)?.get(id)?.observation,
    find: (id: string) => entries.get(id)?.observation,
    ownerKey: (id: string) => entries.get(id)?.owner?.key,
    latest,
    latestFromWindow(observation: ComputerObservation) {
      const key = windowKey(observation);
      const owner = entries.get(observation.id)?.owner?.key;
      return latest(observation.desktopId, candidate => windowKey(candidate) === key && entries.get(candidate.id)?.owner?.key === owner);
    },
    hasCurrentScreenshot: (observation: ComputerObservation) => screenshots.get(windowKey(observation)) === observation.id,
    release,
    clearDesktop: (desktopId: string) => remove(desktopId, () => true),
    releaseActor: (desktopId: string, actor: ComputerActor) => remove(desktopId, owner => owner?.actor === actor),
    releaseMatching(matches: (actor: ComputerActor | undefined) => boolean) {
      for (const desktopId of desktops.keys()) remove(desktopId, owner => matches(owner?.actor));
    },
    clear() {
      desktops.clear();
      entries.clear();
      screenshots.clear();
    },
  };
}

export function observationElement(observation: ComputerObservation, index: number): Record<string, unknown> {
  const element = observation.elements.find(entry => entry.index === index);
  if (!element) throw new HarnessServiceError('invalid-params',
    `Element index ${index} is not in observation ${observation.id}; observe the app again`);
  return element as unknown as Record<string, unknown>;
}

export function observationPage(
  observation: ComputerObservation,
  params: Pick<ComputerObserveParams, 'offset' | 'textLimit' | 'includeScreenshot' | 'includeWindows'>,
): ComputerObservation {
  const offset = params.offset ?? 0;
  const limit = params.textLimit ?? 100;
  if (!Number.isSafeInteger(offset) || offset < 0 || (limit !== 'max' && (!Number.isSafeInteger(limit) || limit < 1))) {
    throw new HarnessServiceError('invalid-params', 'Observation offset must be non-negative; textLimit must be positive or max');
  }
  const total = observation.treeLines.length;
  if (offset > total) throw new HarnessServiceError('invalid-params', `Observation has ${total} tree lines; offset ${offset} is outside it`);
  const end = limit === 'max' ? total : Math.min(total, offset + limit);
  const treeLines = observation.treeLines.slice(offset, end);
  const indexes = new Set(treeLines.flatMap(line => { const match = /^\s*(\d+)\s/.exec(line); return match ? [Number(match[1])] : []; }));
  const { screenshot, windows, app, ...rest } = observation;
  const { windows: appWindows, ...target } = app;
  const inventory = windows ?? appWindows;
  return { ...rest, app: target, treeLines, elements: observation.elements.filter(element => indexes.has(element.index)),
    ...(inventory ? { windowCount: inventory.length } : {}),
    ...(params.includeWindows === true && inventory ? { windows: inventory } : {}),
    treePage: { offset, total, ...(end < total ? { nextOffset: end } : {}) },
    ...(params.includeScreenshot === true && screenshot ? { screenshot } : {}) };
}
