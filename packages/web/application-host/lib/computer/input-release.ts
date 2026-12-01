import { ComputerError } from './computer-error.js';
import type { ComputerPhysicalControl } from './computer-records.js';
import type { ComputerDriverSession } from './driver-host.js';

export interface DesktopInputStop {
  generation: number;
  writerStopped: boolean;
  pending: boolean;
  done: Promise<boolean>;
}

interface InputLane {
  generation: number;
  inputReleaseUnconfirmed: boolean;
  physicalControl?: ComputerPhysicalControl;
  runtimeError?: Error;
  releasedInputOwnerId?: string;
  inputStop?: DesktopInputStop;
}

/** Preserve the original helper's release evidence until its action acknowledges it. */
export function createDesktopInputRelease({
  hostId, controlEpoch, laneFor, drivers, inputOwnerId, barrier, confirmPhysicalRelease,
}: {
  hostId: string;
  controlEpoch: string;
  laneFor(id: string): InputLane;
  drivers: Map<string, ComputerDriverSession>;
  inputOwnerId(driver: ComputerDriverSession): string | undefined;
  barrier<T>(id: string, run: () => Promise<T>): Promise<T>;
  confirmPhysicalRelease(id: string, inputOwnerId?: string): Promise<boolean>;
}) {
  return (id: string, restoreFocus = true): Promise<boolean> => {
    const lane = laneFor(id);
    const original = drivers.get(id);
    const stop: DesktopInputStop = {
      generation: lane.generation, writerStopped: false, pending: true, done: Promise.resolve(false),
    };
    lane.inputStop = stop;

    const confirm = async (owner?: string) => {
      const marker = lane.physicalControl;
      stop.writerStopped = !marker ? !lane.runtimeError
        : marker.owner.hostId === hostId && marker.owner.controlEpoch === controlEpoch
          && (marker.owner.inputOwnerId === owner || marker.owner.inputOwnerId === lane.releasedInputOwnerId);
      return stop.writerStopped && await confirmPhysicalRelease(id, owner);
    };

    // Interrupt the original helper immediately, then cross the lane barrier
    // before claiming that the previous action has drained.
    stop.done = (async () => {
      original?.cancel();
      if (original?.interrupt) {
        const { released } = await original.interrupt({ restoreFocus });
        if (released && drivers.get(id) === original) drivers.delete(id);
        await barrier(id, async () => {});
        return released && await confirm(inputOwnerId(original));
      }
      return barrier(id, async () => {
        const current = drivers.get(id);
        if (!current) {
          if (lane.physicalControl) return confirm(lane.releasedInputOwnerId);
          stop.writerStopped = original === undefined && !lane.runtimeError
            && (!lane.inputReleaseUnconfirmed || Boolean(lane.releasedInputOwnerId));
          return original === undefined && !lane.runtimeError;
        }
        if (!current.alive()) return false;
        const response = await current.request({ tool: 'release_input' });
        if (!response.ok) throw new ComputerError('computer-input-release-unconfirmed',
          response.error ?? 'The input helper did not confirm release');
        return confirm(inputOwnerId(current));
      });
    })().finally(() => { stop.pending = false; });
    return stop.done;
  };
}
