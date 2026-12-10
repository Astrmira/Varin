import React from 'react';
import { getRuntimeEndpointGeneration, type BotGroupPost, type ThreadIdentity, type ThreadsAPI } from '@varin/application-client';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { MaterialLinkContext } from '@/components/materials/MaterialLinkContext';
import { ThreadMaterials } from '@/components/thread/ThreadMaterials';
import { resolveNativeObject } from '@/lib/interactive-ui/native-objects';
import { useThreadStore } from '@/stores/useThreadStore';
import { projectThreadContextUsage } from '@/stores/useThreadContextUsageStore';
import { useI18n } from '@/lib/i18n';
import { lazyWithChunkRecovery } from '@/lib/chunkLoadRecovery';
import type { ResourceFilesViewLocation } from '@/components/views/ResourceFilesView';

const Files = lazyWithChunkRecovery(() => import('@/components/views/ResourceFilesView').then(m => ({ default: m.ResourceFilesView })));
const Plan = lazyWithChunkRecovery(() => import('@/components/thread/ThreadPlan').then(m => ({ default: m.ThreadPlan })));
const Context = lazyWithChunkRecovery(() => import('@/components/layout/ContextSidebarTab').then(m => ({ default: m.ContextPanelContent })));
const Recovery = lazyWithChunkRecovery(() => import('@/components/thread/ThreadRecoveryHistory').then(m => ({ default: m.LinkedThreadRecovery })));
type Source = NonNullable<BotGroupPost['source']>;
type Props = { source: Source; api: ThreadsAPI; label?: string; objectRef: string; onOpenWork(work: NonNullable<BotGroupPost['work']>): void };
type OpenDetail = { kind: 'file'; view: ResourceFilesViewLocation } | { kind: 'plan' | 'context' } | { kind: 'recovery'; operationId: string };

/** Start at the publishing run so a later turn cannot shadow the original file call. */
async function findFileCall(api: ThreadsAPI, identity: ThreadIdentity, runId: string, callId: string, signal: AbortSignal) {
  if (!api.family) return;
  const owner = { threadId: identity.threadId, branchId: identity.branchId };
  const latest = await api.family.read(identity, { ...owner, runId, query: { kind: 'recent', maxItemBytes: 1 } }, signal);
  const matchingCall = (items: typeof latest.items) => items.filter(item => item.tool?.role === 'call' && item.tool.callId === callId).at(-1);
  const found = matchingCall(latest.items);
  if (found) return found.id;
  const beforeId = latest.items[0]?.id;
  if (!beforeId) return;
  const query = { kind: 'range' as const, beforeId, direction: 'older' as const, maxItemBytes: 1 };
  let cursor: string | undefined;
  do {
    const page = await api.family.read(identity, { ...owner, cursor, query }, signal);
    const call = matchingCall(page.items);
    if (call) return call.id;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
}

function MaterialObject({ href, label }: { href: string; label: string }) {
  const open = React.useContext(MaterialLinkContext);
  return <button type="button" className="group-chat-work" onClick={() => open?.(href, label)}>{label} ↗</button>;
}

export function GroupObjectLink({ api, source, label, objectRef, onOpenWork }: Props) {
  const { t } = useI18n();
  const { threadId, branchId, runId } = source;
  const identity = React.useMemo<ThreadIdentity>(() => ({ runtime: 'agent', threadId, branchId }), [threadId, branchId]);
  const threads = useThreadStore(state => state.threads);
  const known = resolveNativeObject(objectRef, { threads });
  const title = label || (known.kind === 'unavailable' ? objectRef : known.title);
  const [detail, setDetail] = React.useState<OpenDetail>();
  const [error, setError] = React.useState('');
  const request = React.useRef<AbortController | null>(null);
  const closeGuard = React.useRef<(() => boolean) | null>(null);
  const guard = React.useCallback((check: (() => boolean) | null) => { closeGuard.current = check; }, []);
  React.useEffect(() => () => request.current?.abort(), [api, identity, runId, objectRef]);
  if (known.kind === 'material' && api.materials) return <ThreadMaterials api={api.materials} identity={identity} readOnly><MaterialObject href={objectRef} label={title} /></ThreadMaterials>;
  const open = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const host = getRuntimeEndpointGeneration();
    const current = () => !controller.signal.aborted && host === getRuntimeEndpointGeneration();
    setError('');
    try {
      if (objectRef.startsWith('recovery:')) {
        setDetail({ kind: 'recovery', operationId: objectRef.slice('recovery:'.length) });
        return;
      }
      if (known.kind === 'file') {
        const itemId = await findFileCall(api, identity, runId, known.callId, controller.signal);
        if (!itemId) throw new Error(t('chat.files.no_source'));
        const target = await api.fileTarget({ ...identity, itemId, path: known.path }, controller.signal);
        if (!current()) return;
        if (target.kind === 'unavailable') throw new Error(t(`chat.files.${target.reason}`));
        const owner = target.resourceOwner ?? { kind: 'local' as const };
        setDetail({ kind: 'file', view: { kind: 'files', key: objectRef, owner, title, initialFile: { resourceId: target.resourceId, location: { resourceOwner: owner, workspaceId: target.workspaceId, root: target.root } } } });
        return;
      }
      const snapshot = await api.snapshot(identity, controller.signal);
      const plan = objectRef.startsWith('plan:') ? await api.plan?.read(identity) : undefined;
      const inspection = objectRef.startsWith('usage:') ? await api.contextInspection(identity, { headId: snapshot.historyPage.head }, controller.signal) : undefined;
      if (!current()) return;
      const object = resolveNativeObject(objectRef, { threads, snapshot, plan, usage: projectThreadContextUsage(snapshot, inspection).usage });
      if (object.kind === 'thread') onOpenWork({ identity: { runtime: 'agent', threadId: object.threadId, branchId: object.branchId }, title: object.title });
      else if (object.kind === 'section' && (object.section === 'plan' || object.section === 'context')) setDetail({ kind: object.section });
      else throw new Error(object.kind === 'unavailable' ? object.title : t('ui.native.ownerUnavailable'));
    } catch (cause) { if (current()) setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  return <div data-native-object-ref={objectRef}>
    <button type="button" className="group-chat-work" onClick={() => void open()}>{title} ↗</button>
    {error && <p role="alert" className="typography-meta text-destructive">{error}</p>}
    {detail && <Dialog open onOpenChange={value => { if (!value && (!closeGuard.current || closeGuard.current())) setDetail(undefined); }}>
      <DialogContent className="flex max-h-[80dvh] max-w-3xl flex-col">
        <DialogTitle>{detail.kind === 'recovery' ? label || t('chat.recovery.title') : title}</DialogTitle>
        <div className="min-h-0 overflow-auto"><React.Suspense fallback={<span role="status">{t('common.loading')}</span>}>
          {detail.kind === 'file' && <div className="h-[60dvh]"><Files view={detail.view} active setCloseGuard={guard} /></div>}
          {detail.kind === 'plan' && api.plan && <Plan api={api.plan} identity={identity} readOnly />}
          {detail.kind === 'context' && <Context identity={identity} readOnly />}
          {detail.kind === 'recovery' && <Recovery identity={identity} operationId={detail.operationId} />}
        </React.Suspense></div>
      </DialogContent>
    </Dialog>}
  </div>;
}
