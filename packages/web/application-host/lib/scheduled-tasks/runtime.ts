import type { CalendarOwner } from './calendar-owner.js';
import { watch } from 'node:fs';
import { dirname as pathDirname } from 'node:path';
import { discoverLoops, loopDirectoriesFor } from './loops.js';
import type { ScheduledTask, createProjectConfigRuntime } from '../projects/project-config.js';

interface ScheduledProject { id: string; path: string }
interface ScheduledTasksRuntimeDependencies {
  listProjects(): Promise<ScheduledProject[]>;
  logger?: Pick<Console, 'warn'>;
  projectConfigRuntime: ReturnType<typeof createProjectConfigRuntime>;
}

/** GUI and Markdown asset discovery. CalendarOwner is the sole execution owner. */
export const createScheduledTasksRuntime = ({ projectConfigRuntime, listProjects, logger = console }: ScheduledTasksRuntimeDependencies) => {
  let owner: CalendarOwner | undefined;
  const lifetime = new AbortController();
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  const projectSyncs = new Map<string, Promise<ScheduledTask[]>>();
  const projectPathByID = new Map<string, string>();
  const calendarOwner = (): CalendarOwner => {
    if (!owner) throw new Error('Calendar owner is unavailable');
    return owner;
  };
  const synchronizeProject = async (projectID: string, signal: AbortSignal): Promise<ScheduledTask[]> => {
    signal.throwIfAborted();
    // A failed or partial read cannot publish an empty scan or use a stale project path.
    const projects = await listProjects();
    signal.throwIfAborted();
    const project = projects.find(value => value.id === projectID);
    if (!project?.path) throw new Error('Calendar project is unavailable');
    projectPathByID.set(projectID, project.path);
    const loops = await discoverLoops(project.path, { logger });
    signal.throwIfAborted();
    const tasks = await projectConfigRuntime.reconcileLoopTasks(projectID, loops);
    const projected = await calendarOwner().sync(projectID, tasks, signal);
    const activeTasks = projected.filter(task => !task.loopShadowed);
    await refreshLoopWatchers(signal);
    return activeTasks;
  };

  const syncProject = (projectID: string, caller?: AbortSignal): Promise<ScheduledTask[]> => {
    const signal = caller ? AbortSignal.any([lifetime.signal, caller]) : lifetime.signal;
    if (signal.aborted) return Promise.reject(signal.reason);
    const previous = projectSyncs.get(projectID) ?? Promise.resolve([]);
    const work = previous.catch(() => []).then(() => synchronizeProject(projectID, signal));
    projectSyncs.set(projectID, work);
    void work.finally(() => { if (projectSyncs.get(projectID) === work) projectSyncs.delete(projectID); }).catch(() => undefined);
    return work;
  };

  const syncAllProjects = async (signal: AbortSignal): Promise<void> => {
    const projects = await listProjects();
    signal.throwIfAborted();
    const activeProjectIDs = new Set<string>();
    projectPathByID.clear();
    for (const project of projects) {
      if (!project?.id || !project?.path) {
        continue;
      }
      activeProjectIDs.add(project.id);
      projectPathByID.set(project.id, project.path);
    }

    const errors: unknown[] = [];
    try { await calendarOwner().removeMissingProjects(activeProjectIDs, signal); } catch (error) { errors.push(error); }
    for (const projectID of activeProjectIDs) {
      signal.throwIfAborted();
      try { await syncProject(projectID, signal); } catch (error) { errors.push(error); }
    }
    await refreshLoopWatchers(signal);
    if (errors.length) throw new AggregateError(errors, 'Some calendar project assets require attention');
  };

  // Markdown loop files are an authority surface: edits must reach the
  // scheduler without someone opening the task list. Watch each discovered
  // loops directory (project ancestors + user scope) and resync debounced.
  const loopWatchers = new Map<string, ReturnType<typeof watch>>();
  let loopResyncTimer: ReturnType<typeof setTimeout> | undefined;

  const onLoopDirectoryEvent = (): void => {
    if (lifetime.signal.aborted) return;
    if (loopResyncTimer) clearTimeout(loopResyncTimer);
    loopResyncTimer = setTimeout(() => {
      loopResyncTimer = undefined;
      void owner?.refreshAssets().catch((error) => {
        logger.warn?.('[ScheduledTasks] Markdown loop resync failed:', error);
      });
    }, 250);
  };

  const refreshLoopWatchers = async (signal: AbortSignal): Promise<void> => {
    if (!starting || signal.aborted) return;
    const wanted = new Set<string>();
    for (const projectPath of projectPathByID.values()) {
      for (const entry of await loopDirectoriesFor(projectPath)) {
        wanted.add(entry.directory);
        // Watching the .agents parent also catches the loops directory being
        // created for the first time. Watching its parent catches the first
        // creation of .agents itself; both missing directories cannot otherwise
        // produce an fs.watch event.
        const agentsDirectory = pathDirname(entry.directory);
        wanted.add(agentsDirectory);
        wanted.add(pathDirname(agentsDirectory));
      }
    }
    // Directory discovery can finish after stop closed the current watchers.
    // Do not recreate a watcher from that obsolete in-flight refresh.
    if (signal.aborted) return;
    for (const [directory, watcher] of loopWatchers) {
      if (!wanted.has(directory)) {
        watcher.close();
        loopWatchers.delete(directory);
      }
    }
    for (const directory of wanted) {
      if (loopWatchers.has(directory)) continue;
      try {
        const watcher = watch(directory, { persistent: false }, onLoopDirectoryEvent);
        watcher.on('error', () => {
          watcher.close();
          loopWatchers.delete(directory);
        });
        loopWatchers.set(directory, watcher);
      } catch {
        // Directory does not exist yet; a later sync retries.
      }
    }
  };

  const start = async (): Promise<void> => {
    lifetime.signal.throwIfAborted();
    return starting ??= calendarOwner().start(syncAllProjects);
  };

  const stop = (): Promise<void> => {
    if (stopping) return stopping;
    lifetime.abort();
    const draining = owner?.stop();
    const closing = [...loopWatchers.values()].map(watcher => new Promise<void>(resolve => {
      watcher.once('close', resolve); watcher.close();
    }));
    loopWatchers.clear();
    if (loopResyncTimer) clearTimeout(loopResyncTimer);
    loopResyncTimer = undefined;
    stopping = Promise.allSettled([...closing, draining, ...projectSyncs.values()]).then(() => undefined);
    return stopping;
  };

  const status = async (projectID?: string) => {
    const current = await calendarOwner().status(projectID);
    return {
      hasEnabledScheduledTasks: current.enabled > 0,
      hasRunningScheduledTasks: current.running > 0,
      enabledScheduledTasksCount: current.enabled,
      runningScheduledTasksCount: current.running,
    };
  };

  return {
    start, stop, syncProject, calendarOwner,
    setCalendarOwner(next: CalendarOwner) {
      if (owner) throw new Error('Calendar owner already installed');
      owner = next;
    },
    getStatus: () => status(),
    getActivity: (signal: AbortSignal) => calendarOwner().activity(loopWatchers.size > 0, signal),
    getProjectStatus: (projectID: string) => status(projectID),
  };
};
