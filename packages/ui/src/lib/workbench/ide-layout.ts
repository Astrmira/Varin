const IDE_WORKBENCH_LAYOUT_VERSION = 1 as const;

export type IdeWorkbenchActivityId = 'explorer' | 'search' | 'git' | 'run' | 'extensions';

/**
 * The secondary sidebar hosts the Agent session only. Notes and todos stay with the Agent profile,
 * and Git diffs open in the editor area, so no second built-in view is needed here. Extension
 * contributions are still preserved in the stack's view IDs, so this stays internal rather than
 * becoming a published vocabulary of one.
 */
type IdeWorkbenchSecondaryId = 'session';

export type VarinIdeLayoutNode =
  | {
      axis: 'horizontal' | 'vertical';
      children: string[];
      id: string;
      kind: 'split';
      weights: number[];
    }
  | {
      activeViewId?: string;
      id: string;
      kind: 'stack';
      viewIds: string[];
      visible: boolean;
    }
  | { id: string; kind: 'editor-area' };

export interface VarinIdeLayoutDocument {
  schemaVersion: typeof IDE_WORKBENCH_LAYOUT_VERSION;
  rootId: string;
  nodes: Record<string, VarinIdeLayoutNode>;
  floating: Array<{ viewId: string; x: number; y: number; width: number; height: number }>;
  activityVisible: boolean;
  statusVisible: boolean;
}

export type IdeWorkbenchLayoutStatus = 'empty' | 'failure' | 'loading' | 'malformed' | 'missing' | 'ready';

export interface IdeWorkbenchLayoutState {
  document: VarinIdeLayoutDocument;
  dirty: boolean;
  errorMessage: string | null;
  profileId: string;
  providerId: string | null;
  revision: number;
  status: IdeWorkbenchLayoutStatus;
  workspaceId: string;
}

export interface IdeWorkbenchLayoutProjection {
  activity: IdeWorkbenchActivityId;
  activityVisible: boolean;
  bottomPanelVisible: boolean;
  mainWeights: [number, number, number];
  primaryVisible: boolean;
  secondaryVisible: boolean;
  statusVisible: boolean;
}

export const IDE_LAYOUT_NODE_IDS = {
  root: 'ide.root',
  primary: 'ide.primary',
  center: 'ide.center',
  editor: 'ide.editor',
  bottom: 'ide.bottom',
  secondary: 'ide.secondary',
} as const;

const ACTIVITY_VIEW_IDS: IdeWorkbenchActivityId[] = ['explorer', 'search', 'git', 'run', 'extensions'];
const SECONDARY_VIEW_IDS: IdeWorkbenchSecondaryId[] = ['session'];
const RETIRED_SECONDARY_VIEW_IDS = new Set(['agent', 'context', 'fleet', 'recovery']);
const BOTTOM_VIEW_IDS = ['terminal', 'problems', 'output', 'tasks'];

export const DEFAULT_IDE_WORKBENCH_LAYOUT: VarinIdeLayoutDocument = {
  schemaVersion: IDE_WORKBENCH_LAYOUT_VERSION,
  rootId: IDE_LAYOUT_NODE_IDS.root,
  nodes: {
    [IDE_LAYOUT_NODE_IDS.root]: {
      id: IDE_LAYOUT_NODE_IDS.root,
      kind: 'split',
      axis: 'horizontal',
      children: [IDE_LAYOUT_NODE_IDS.primary, IDE_LAYOUT_NODE_IDS.center, IDE_LAYOUT_NODE_IDS.secondary],
      weights: [0.2, 0.55, 0.25],
    },
    [IDE_LAYOUT_NODE_IDS.primary]: {
      id: IDE_LAYOUT_NODE_IDS.primary,
      kind: 'stack',
      activeViewId: 'explorer',
      viewIds: ACTIVITY_VIEW_IDS,
      visible: true,
    },
    [IDE_LAYOUT_NODE_IDS.center]: {
      id: IDE_LAYOUT_NODE_IDS.center,
      kind: 'split',
      axis: 'vertical',
      children: [IDE_LAYOUT_NODE_IDS.editor, IDE_LAYOUT_NODE_IDS.bottom],
      weights: [0.7, 0.3],
    },
    [IDE_LAYOUT_NODE_IDS.editor]: { id: IDE_LAYOUT_NODE_IDS.editor, kind: 'editor-area' },
    [IDE_LAYOUT_NODE_IDS.bottom]: {
      id: IDE_LAYOUT_NODE_IDS.bottom,
      kind: 'stack',
      activeViewId: 'terminal',
      viewIds: BOTTOM_VIEW_IDS,
      visible: false,
    },
    [IDE_LAYOUT_NODE_IDS.secondary]: {
      id: IDE_LAYOUT_NODE_IDS.secondary,
      kind: 'stack',
      activeViewId: 'session',
      viewIds: SECONDARY_VIEW_IDS,
      visible: true,
    },
  },
  floating: [],
  activityVisible: true,
  statusVisible: true,
};

const isObject = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const parseNode = (value: unknown, key: string): VarinIdeLayoutNode => {
  if (!isObject(value) || value.id !== key || typeof value.kind !== 'string') {
    throw new Error(`Invalid IDE layout node: ${key}`);
  }
  if (value.kind === 'editor-area') return { id: key, kind: 'editor-area' };
  if (value.kind === 'stack') {
    if (!Array.isArray(value.viewIds) || !value.viewIds.every((item) => typeof item === 'string' && item.length > 0)) {
      throw new Error(`Invalid IDE layout stack: ${key}`);
    }
    const viewIds = [...new Set(value.viewIds)];
    if (viewIds.length !== value.viewIds.length || typeof value.visible !== 'boolean') {
      throw new Error(`Invalid IDE layout stack: ${key}`);
    }
    const activeViewId = typeof value.activeViewId === 'string' && viewIds.includes(value.activeViewId)
      ? value.activeViewId
      : undefined;
    return { id: key, kind: 'stack', viewIds, visible: value.visible, ...(activeViewId ? { activeViewId } : {}) };
  }
  if (value.kind === 'split') {
    if (
      (value.axis !== 'horizontal' && value.axis !== 'vertical')
      || !Array.isArray(value.children)
      || value.children.length < 2
      || !value.children.every((item) => typeof item === 'string' && item.length > 0)
      || !Array.isArray(value.weights)
      || value.weights.length !== value.children.length
      || !value.weights.every((item) => finite(item) && item >= 0)
      || value.weights.every((item) => item === 0)
    ) {
      throw new Error(`Invalid IDE layout split: ${key}`);
    }
    return {
      id: key,
      kind: 'split',
      axis: value.axis,
      children: [...value.children],
      weights: [...value.weights],
    };
  }
  throw new Error(`Unknown IDE layout node kind: ${key}`);
};

export const parseIdeWorkbenchLayout = (value: unknown): VarinIdeLayoutDocument => {
  if (!isObject(value) || value.schemaVersion !== IDE_WORKBENCH_LAYOUT_VERSION) {
    throw new Error('Unsupported IDE layout document');
  }
  if (typeof value.rootId !== 'string' || !isObject(value.nodes) || !Array.isArray(value.floating)) {
    throw new Error('Malformed IDE layout document');
  }
  if (typeof value.activityVisible !== 'boolean' || typeof value.statusVisible !== 'boolean') {
    throw new Error('Malformed IDE layout visibility');
  }
  const nodes = Object.fromEntries(Object.entries(value.nodes).map(([key, node]) => [key, parseNode(node, key)]));
  const secondary = nodes[IDE_LAYOUT_NODE_IDS.secondary];
  if (secondary?.kind === 'stack') {
    const preserved = secondary.viewIds.filter((viewId) => (
      !SECONDARY_VIEW_IDS.includes(viewId as IdeWorkbenchSecondaryId)
      && !RETIRED_SECONDARY_VIEW_IDS.has(viewId)
    ));
    // A retired or unknown active view falls back to the session; a surviving extension view keeps
    // its selection so a package update does not silently reset the user's choice.
    const active = secondary.activeViewId;
    nodes[IDE_LAYOUT_NODE_IDS.secondary] = {
      ...secondary,
      activeViewId: active !== undefined && preserved.includes(active) ? active : 'session',
      viewIds: [...SECONDARY_VIEW_IDS, ...preserved],
    };
  }
  if (!nodes[value.rootId]) throw new Error('IDE layout root is missing');
  for (const node of Object.values(nodes)) {
    if (node.kind === 'split' && node.children.some((child) => !nodes[child])) {
      throw new Error(`IDE layout split ${node.id} references a missing node`);
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new Error('IDE layout contains a cycle');
    if (visited.has(id)) return;
    visiting.add(id);
    const node = nodes[id];
    if (node?.kind === 'split') node.children.forEach(visit);
    visiting.delete(id);
    visited.add(id);
  };
  visit(value.rootId);
  const floating = value.floating.map((item) => {
    if (!isObject(item) || typeof item.viewId !== 'string' || !['x', 'y', 'width', 'height'].every((key) => finite(item[key]))) {
      throw new Error('Malformed IDE floating view');
    }
    return {
      viewId: item.viewId,
      x: item.x as number,
      y: item.y as number,
      width: item.width as number,
      height: item.height as number,
    };
  });
  return {
    schemaVersion: IDE_WORKBENCH_LAYOUT_VERSION,
    rootId: value.rootId,
    nodes,
    floating,
    activityVisible: value.activityVisible,
    statusVisible: value.statusVisible,
  };
};

const stack = (document: VarinIdeLayoutDocument, id: string): Extract<VarinIdeLayoutNode, { kind: 'stack' }> => {
  const node = document.nodes[id];
  if (!node || node.kind !== 'stack') throw new Error(`IDE layout stack is unavailable: ${id}`);
  return node;
};

const split = (document: VarinIdeLayoutDocument, id: string): Extract<VarinIdeLayoutNode, { kind: 'split' }> => {
  const node = document.nodes[id];
  if (!node || node.kind !== 'split') throw new Error(`IDE layout split is unavailable: ${id}`);
  return node;
};

export const projectIdeWorkbenchLayout = (document: VarinIdeLayoutDocument): IdeWorkbenchLayoutProjection => {
  const root = split(document, IDE_LAYOUT_NODE_IDS.root);
  const primary = stack(document, IDE_LAYOUT_NODE_IDS.primary);
  const secondary = stack(document, IDE_LAYOUT_NODE_IDS.secondary);
  const bottom = stack(document, IDE_LAYOUT_NODE_IDS.bottom);
  const weights = root.weights.length === 3 ? root.weights : [0.2, 0.55, 0.25];
  return {
    activity: ACTIVITY_VIEW_IDS.includes(primary.activeViewId as IdeWorkbenchActivityId)
      ? primary.activeViewId as IdeWorkbenchActivityId
      : 'explorer',
    activityVisible: document.activityVisible,
    bottomPanelVisible: bottom.visible,
    mainWeights: [weights[0] ?? 0, weights[1] ?? 1, weights[2] ?? 0],
    primaryVisible: primary.visible,
    secondaryVisible: secondary.visible,
    statusVisible: document.statusVisible,
  };
};

export const updateIdeLayoutNode = (
  document: VarinIdeLayoutDocument,
  node: VarinIdeLayoutNode,
): VarinIdeLayoutDocument => ({
  ...document,
  nodes: { ...document.nodes, [node.id]: node },
});
