import type { ChildProcess } from 'node:child_process';

/** Wait for the original provider process and its pipes to close. */
export function ownTunnelProcess(child: ChildProcess) {
  const closed = new Promise<void>(resolve => { child.once('close', () => resolve()); });
  return async () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGINT');
    }
    await closed;
  };
}
