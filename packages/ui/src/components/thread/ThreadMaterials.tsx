import React from 'react';
import { getRuntimeEndpointGeneration, subscribeRuntimeEndpointChanged, subscribeRuntimeEndpointWillChange, ThreadRequestError } from '@varin/application-client';
import type { ThreadIdentity, ThreadMaterialsAPI } from '@varin/application-client';
import { PdfMaterialReader, type PdfMaterialDraft, type PdfMaterialReaderPort } from '@/components/materials/PdfMaterialReader';
import { MaterialLinkContext } from '@/components/materials/MaterialLinkContext';
import { formatPdfMaterialCitationUrl, parsePdfMaterialCitationUrl } from '@/lib/materials/pdfMaterialCitation';
import { Button } from '@/components/ui/button';
import { ThreadMaterialDraftContext } from './ThreadMaterialDraftContext';
import { formatWebSourceCitation, parseWebSourceCitation, type OfficeFormat } from '@varin/protocol';
import { officeFormat, threadMaterialsFromResult, type Material } from './threadMaterialsFromResult';
import { WebMaterialReader } from '@/components/materials/WebMaterialReader';
import { OfficeMaterialReader } from '@/components/materials/OfficeMaterialReader';
import { appendThreadDraftText } from '@/lib/agent-runtime/threadNavigation';
import { toast } from '@/components/ui';

export function ThreadMaterialLinks({ data }: { data: unknown }) {
  const open = React.useContext(MaterialLinkContext);
  if (!open) return null;
  return <>{threadMaterialsFromResult(data).map(material => <Button key={material.snapshotId} type="button" variant="outline" size="sm"
    onClick={() => open(material.web ? formatWebSourceCitation(material.web) : formatPdfMaterialCitationUrl(material) + (material.format ? `&format=${material.format}` : ''), material.title)}>{material.title} ↗</Button>)}</>;
}

/** The enclosing Thread supplies identity; global Pi events cannot select or retarget it. */
export function ThreadMaterials({ api, identity, onAddRegion, children, readOnly }: {
  api: Pick<ThreadMaterialsAPI, 'read'>; identity: ThreadIdentity; onAddRegion?: (region: PdfMaterialDraft) => void; children: React.ReactNode; readOnly?: boolean;
}) {
  const host = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  const owner = React.useMemo(() => ({ api, identity: { runtime: 'agent' as const, threadId: identity.threadId, branchId: identity.branchId }, host, active: true }), [api, identity.threadId, identity.branchId, host]);
  const current = React.useRef(owner); current.current = owner;
  const addRegion = React.useRef(onAddRegion); addRegion.current = onAddRegion;
  const [selected, setSelected] = React.useState<{ owner: typeof owner; material: Material } | null>(null);
  const opening = React.useRef<AbortController | null>(null);
  React.useEffect(() => {
    owner.active = host === getRuntimeEndpointGeneration();
    const stop = subscribeRuntimeEndpointWillChange(() => { owner.active = false; setSelected(null); });
    return () => { owner.active = false; opening.current?.abort(); stop(); };
  }, [host, owner]);
  const open = React.useCallback((href: string, title: string) => {
    const web = parseWebSourceCitation(href);
    const material = parsePdfMaterialCitationUrl(href) ?? (web ? { snapshotId: web.snapshotId, page: 1 } : null);
    const query = new URLSearchParams(href.slice(href.indexOf('?') + 1));
    const format = query.get('format');
    if (!material || current.current !== owner || !owner.active || host !== getRuntimeEndpointGeneration()) return;
    opening.current?.abort();
    const controller = new AbortController(); opening.current = controller;
    const select = (kind?: OfficeFormat, isWeb = false, retainedTitle?: string) => {
      if (controller.signal.aborted || current.current !== owner || !owner.active) return;
      setSelected({ owner, material: { ...material, title: retainedTitle || title || 'Document', ...(kind ? { format: kind } : {}),
        ...(isWeb ? { web: web ?? { snapshotId: material.snapshotId } } : {}),
        ...(query.get('section') ? { section: query.get('section')! } : {}), ...(query.get('objectId') ? { objectId: query.get('objectId')! } : {}) } });
    };
    if (officeFormat(format)) { select(format); return; }
    // Citation URLs need not guess a format; the retained material is authoritative.
    void api.read(owner.identity, { snapshotId: material.snapshotId, view: 'overview' }, controller.signal).then(result => {
      if (result.status !== 'ok') throw new Error('reason' in result ? result.reason : 'Document unavailable');
      const kind = result.snapshot?.document?.kind;
      select(officeFormat(kind) ? kind : undefined, !kind, result.snapshot?.title || result.title);
    }).catch(error => { if (!controller.signal.aborted && owner.active) toast.error(String(error)); });
  }, [api, host, owner]);
  const canAddRegion = Boolean(onAddRegion);
  const reader = React.useMemo<PdfMaterialReaderPort>(() => ({
    key: JSON.stringify([host, identity.threadId, identity.branchId]),
    isCurrent: () => current.current === owner && owner.active && host === getRuntimeEndpointGeneration(),
    async read(request, signal) {
      if (!request.snapshotId || request.path !== undefined || request.artifact !== undefined) throw new Error('Select a retained Thread material');
      try { return await api.read(owner.identity, { ...request, snapshotId: request.snapshotId }, signal); }
      catch (error) {
        if (error instanceof ThreadRequestError) throw new Error(error.status === 403 ? 'Access to this material is denied.'
          : error.status === 404 ? 'This retained material is no longer available.' : `Could not read this material (${error.code}).`);
        throw error;
      }
    },
    ...(canAddRegion ? { addRegion: (region: PdfMaterialDraft) => {
      if (current.current !== owner || !owner.active || host !== getRuntimeEndpointGeneration()) throw new Error('Thread changed');
      addRegion.current?.(region);
    } } : {}),
  }), [api, host, identity.threadId, identity.branchId, owner, canAddRegion]);
  const close = () => { opening.current?.abort(); setSelected(null); };
  const material = selected?.owner === owner && owner.active ? selected.material : null;
  return <MaterialLinkContext.Provider value={open}>
    <ThreadMaterialDraftContext.Provider value={reader.addRegion ?? null}>
    {children}
    {material?.web ? <WebMaterialReader key={`${reader.key}:${material.snapshotId}`} reader={reader} citation={material.web} title={material.title} onOpenChange={value => { if (!value) close(); }} onQuote={readOnly ? undefined : (text, href) => {
      if (!reader.isCurrent()) return;
      appendThreadDraftText(identity, `[${material.title.replace(/[[\]]/g, '')}](${href})\n${text.split('\n').map(line => `> ${line}`).join('\n')}`);
    }} /> : material?.format ? <OfficeMaterialReader key={`${reader.key}:${material.snapshotId}`} reader={reader} title={material.title} snapshotId={material.snapshotId} sourceHash={material.sourceHash}
      initialSection={material.section} initialObjectId={material.objectId} onOpenChange={value => { if (!value) close(); }} onQuote={readOnly ? undefined : quote => {
        if (!reader.isCurrent()) return;
        const href = formatPdfMaterialCitationUrl({ snapshotId: quote.snapshotId, sourceHash: quote.sourceHash, page: 1 })
          + `&format=${quote.format}&section=${encodeURIComponent(quote.section)}&objectId=${encodeURIComponent(quote.objectId)}`;
        appendThreadDraftText(identity, `[${material.title.replace(/[[\]]/g, '')}](${href})\n${quote.text.split('\n').map(line => `> ${line}`).join('\n')}`);
      }} /> : material && <PdfMaterialReader key={reader.key} reader={reader} title={material.title} snapshotId={material.snapshotId}
      sourceHash={material.sourceHash} initialPage={material.page} initialRegion={material.region} analysisId={material.analysisId}
      onOpenChange={value => { if (!value) close(); }} />}
    </ThreadMaterialDraftContext.Provider>
  </MaterialLinkContext.Provider>;
}
