import type { WorkingResult } from './types.js';

export interface SourcePathMap { from: string; to: string }
export function scopeSourcePathMap(base: SourcePathMap, prefix: string): SourcePathMap {
  if (prefix === base.from) return { from: '', to: base.to };
  if (!base.from || prefix.startsWith(`${base.from}/`)) {
    const relative = base.from ? prefix.slice(base.from.length + 1) : prefix;
    return { from: '', to: [base.to, relative].filter(Boolean).join('/') };
  }
  if (!prefix || base.from.startsWith(`${prefix}/`)) {
    return { from: prefix ? base.from.slice(prefix.length + 1) : base.from, to: base.to };
  }
  throw new Error('The selected Agent sources are disjoint');
}

export function mapSourcePath(file: string, mapping: SourcePathMap): string | null {
  if (file === '.') file = '';
  if (mapping.from && file !== mapping.from && !file.startsWith(`${mapping.from}/`)) return null;
  const relative = mapping.from ? file.slice(mapping.from.length).replace(/^\//, '') : file;
  return [mapping.to, relative].filter(Boolean).join('/') || '.';
}
export function mapSourceResult(result: WorkingResult, mapping?: SourcePathMap): WorkingResult {
  if (!mapping || !mapping.from && !mapping.to) return result;
  const states = <T>(values: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(values).flatMap(([file, state]) => {
    const mapped = mapSourcePath(file, mapping); return mapped ? [[mapped, state]] : [];
  }));
  return { ...result, ...(result.textFormats ? { textFormats: states(result.textFormats) } : {}), baseStates: states(result.baseStates), pathStates: states(result.pathStates),
    changedPaths: result.changedPaths.flatMap(file => { const mapped = mapSourcePath(file, mapping); return mapped ? [mapped] : []; }) };
}
