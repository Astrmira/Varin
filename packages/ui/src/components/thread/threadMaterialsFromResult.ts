import type { OfficeFormat, WebSourceCitation } from '@varin/protocol';
import type { PdfMaterialCitation } from '@/lib/materials/pdfMaterialCitation';

const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
export type Material = PdfMaterialCitation & { title: string; finalUrl?: string; format?: OfficeFormat; section?: string; objectId?: string; range?: string; web?: WebSourceCitation };
export const officeFormat = (value: unknown): value is OfficeFormat => value === 'docx' || value === 'xlsx' || value === 'pptx';

/** Inspect only the Web domain's explicit FetchResult/WebSearchResult fields. Hashes are never authority. */
export function threadMaterialsFromResult(data: unknown): Material[] {
  const result = record(data);
  if (!result) return [];
  const candidates = Array.isArray(result.papers) ? result.papers.map(paper => ({ status: 'ok', snapshot: record(record(paper)?.source)?.snapshot })) : Array.isArray(result.items) ? result.items.flatMap(item => {
    const value = record(item);
    return [value?.fetch, ...(Array.isArray(value?.results) ? value.results.map(hit => ({ status: 'ok', snapshot: record(record(hit)?.source)?.snapshot })) : [])];
  }) : [result];
  const found = new Map<string, Material>();
  for (const candidate of candidates) {
    const fetched = record(candidate);
    if (fetched?.status !== 'ok') continue;
    if (officeFormat(fetched.format) && typeof fetched.snapshotId === 'string') {
      found.set(fetched.snapshotId, { snapshotId: fetched.snapshotId, page: 1, format: fetched.format,
        title: typeof fetched.title === 'string' ? fetched.title : fetched.format.toUpperCase(), ...(typeof fetched.revision === 'string' ? { sourceHash: fetched.revision } : {}) });
      continue;
    }
    const snapshot = record(fetched.snapshot);
    const source = record(fetched.sourceSnapshot);
    const selected = snapshot ?? source;
    if (typeof selected?.snapshotId !== 'string' || !selected.snapshotId) continue;
    const document = record(selected.document);
    const hash = record(document?.source)?.contentHash;
    const overview = record(fetched.overview);
    const finalUrl = typeof selected.finalUrl === 'string' ? selected.finalUrl : typeof fetched.finalUrl === 'string' ? fetched.finalUrl : undefined;
    const title = typeof selected.title === 'string' ? selected.title : typeof fetched.title === 'string' ? fetched.title : typeof overview?.title === 'string' ? overview.title : finalUrl || 'Document';
    found.set(selected.snapshotId, { snapshotId: selected.snapshotId, page: 1, title, finalUrl,
      ...(!document ? { web: { snapshotId: selected.snapshotId, ...(typeof selected.contentHash === 'string' ? { contentHash: selected.contentHash } : {}) } } : {}),
      ...(officeFormat(document?.kind) ? { format: document.kind } : {}),
      ...(typeof hash === 'string' ? { sourceHash: hash } : {}) });
  }
  return [...found.values()];
}
