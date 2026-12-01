export type OfficeFormat = 'docx' | 'xlsx' | 'pptx';
export const OFFICE_FORMAT_MIME_TYPES = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
} as const;
export const OFFICE_FILE_TYPES = {
  ...OFFICE_FORMAT_MIME_TYPES,
  docm: 'application/vnd.ms-word.document.macroEnabled.12',
  dotx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
  dotm: 'application/vnd.ms-word.template.macroEnabled.12',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  xltx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.template',
  xltm: 'application/vnd.ms-excel.template.macroEnabled.12',
  pptm: 'application/vnd.ms-powerpoint.presentation.macroEnabled.12',
  potx: 'application/vnd.openxmlformats-officedocument.presentationml.template',
  potm: 'application/vnd.ms-powerpoint.template.macroEnabled.12',
  ppsx: 'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
  xlsb: 'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  doc: 'application/msword',
  xls: 'application/vnd.ms-excel',
  ppt: 'application/vnd.ms-powerpoint',
  rtf: 'application/rtf',
} as const;
export type OfficeFileType = keyof typeof OFFICE_FILE_TYPES;
export const OFFICE_FAMILIES: Record<OfficeFileType, OfficeFormat> = {
  docx:'docx', docm:'docx', dotx:'docx', dotm:'docx', doc:'docx', odt:'docx', rtf:'docx',
  xlsx:'xlsx', xlsm:'xlsx', xltx:'xlsx', xltm:'xlsx', xls:'xlsx', xlsb:'xlsx', ods:'xlsx',
  pptx:'pptx', pptm:'pptx', potx:'pptx', potm:'pptx', ppsx:'pptx', ppt:'pptx', odp:'pptx',
};
export type DocumentMimeType = 'application/pdf' | (typeof OFFICE_FILE_TYPES)[OfficeFileType];
export const DOCUMENT_MIME_TYPES: readonly DocumentMimeType[] = ['application/pdf', ...Object.values(OFFICE_FILE_TYPES)];
export const DOCUMENT_FILE_ACCEPT = ['.pdf', ...Object.keys(OFFICE_FILE_TYPES).map(ext => '.' + ext), 'application/pdf'].join(',');
export function documentMimeType(filename: string, mime = ''): DocumentMimeType | undefined {
  const match = DOCUMENT_MIME_TYPES.find(type => type.toLowerCase() === mime.toLowerCase());
  if (match) return match;
  const extension = filename.split('.').at(-1)?.toLowerCase();
  return extension === 'pdf' ? 'application/pdf' : extension && Object.hasOwn(OFFICE_FILE_TYPES, extension) ? OFFICE_FILE_TYPES[extension as OfficeFileType] : undefined;
}
export type OfficeCellValue = string | number | boolean | null | { formula: string };
export interface OfficeReadRequest {
  ref?: string;
  path?: string;
  snapshotId?: string;
  view?: 'overview' | 'content' | 'find';
  section?: string;
  objectId?: string;
  range?: string;
  query?: string;
  offset?: number;
  limit?: number;
}
export interface OfficeObject {
  id: string;
  anchor?: string;
  displayValue?: string;
  kind: 'paragraph' | 'table' | 'cell' | 'shape' | 'picture' | 'chart' | 'notes' | 'comment';
  text?: string;
  style?: Record<string, unknown>;
  value?: string | number | boolean | null;
  formula?: { text: string; kind?: string; sharedIndex?: string; range?: string };
  cachedValue?: string | number | boolean | null;
  calculation?: 'stored-unverified' | 'needs-recalculation';
  address?: string;
  rows?: { cells: { text: string; objectIds: string[]; columnSpan?: number; verticalMerge?: string }[] }[];
  geometry?: { x: number; y: number; width: number; height: number; unit: 'inch'; space?: 'slide' | 'group' };
  chart?: { type?: string; series: { name: string; categories: string[]; values: (number | null)[]; formulas: string[] }[] };
  references?: { kind: string; target: string; external?: boolean }[];
}
export interface OfficeSection { id: string; name: string; kind: 'document' | 'header' | 'footer' | 'comments' | 'footnotes' | 'endnotes' | 'worksheet' | 'slide' | 'notes' }
export interface OfficeReadResult {
  /** Original source observation, distinct from the immutable material snapshot. */
  sourceObservation?: {path:string;readVersion:string};
  status: 'ok';
  format: OfficeFormat;
  revision: string;
  sections: OfficeSection[];
  objects?: OfficeObject[];
  offset?: number;
  nextOffset?: number;
  total?: number;
  warnings?: string[];
  snapshotId?: string;
  title?: string;
  metadata?: Record<string, unknown>;
}
export type OfficeEdit =
  | { action: 'replace_text'; objectId?: string; section?: string; oldText: string; newText: string; all?: boolean; trackChanges?: boolean }
  | { action: 'set_text'; objectId: string; text: string; trackChanges?: boolean }
  | { action: 'insert_paragraph'; afterId: string; text: string; style?: string; before?: boolean }
  | { action: 'insert_table'; afterId: string; rows: string[][]; before?: boolean }
  | { action: 'delete_object'; objectId: string }
  | { action: 'edit_table_row'; objectId: string; row: number; operation: 'insert' | 'delete'; cells?: string[] }
  | { action: 'set_table_cell'; objectId: string; row: number; column: number; text: string }
  | { action: 'add_comment'; objectId: string; text: string; selection?: string }
  | { action: 'resolve_revisions'; decision: 'accept' | 'reject'; objectId?: string; author?: string }
  | { action: 'format_paragraph'; objectId: string; style: string }
  | { action: 'format_text'; objectId: string; selection: string; bold?: boolean; italic?: boolean; color?: string; highlight?: string }
  | { action: 'clear_cells'; sheet: string; range: string }
  | { action: 'fill_formula'; sheet: string; from: string; range: string }
  | { action: 'append_table_rows'; sheet: string; table: string; values: OfficeCellValue[][] }
  | { action: 'edit_slide'; slide: string; operation: 'copy' | 'move' | 'delete'; index?: number }
  | { action: 'add_slide'; layout: string; placeholders: Record<string, string>; index?: number }
  | { action: 'replace_image'; objectId: string; path: string }
  | { action: 'update_chart'; objectId: string; series: { name: string; categories: string[]; values: number[] }[] }
  | { action: 'set_cells'; sheet: string; start: string; values: OfficeCellValue[][]; numberFormat?: string; copyStyleFrom?: string }
  | { action: 'add_sheet'; name: string }
  | { action: 'move_shape'; objectId: string; x?: number; y?: number; width?: number; height?: number };
export type OfficeEngineEdit =
  | { action: 'update_fields' }
  | { action: 'shift_sheet'; sheet: string; axis: 'rows' | 'columns'; index: number; count: number; operation: 'insert' | 'delete' }
  | { action: 'rename_sheet'; sheet: string; name: string }
  | { action: 'sort_range'; sheet: string; range: string; column: number; descending?: boolean; header?: boolean }
  | { action: 'refresh_pivot'; sheet: string; name: string }
  | { action: 'chart_source'; sheet: string; chart: string; range: string };
const officeEngineActions = new Set<string>(['update_fields', 'shift_sheet', 'rename_sheet', 'sort_range', 'refresh_pivot', 'chart_source']);
export const isOfficeEngineEdit = (edit: OfficeEdit | OfficeEngineEdit): edit is OfficeEngineEdit => officeEngineActions.has(edit.action);
export interface OfficeTextRun { text: string; bold?: boolean; italic?: boolean; font?: string; size?: number; color?: string }
export type OfficeDocumentBlock =
  | { kind: 'paragraph'; text?: string; runs?: OfficeTextRun[]; heading?: number; bullet?: boolean; style?: string; alignment?: 'left' | 'center' | 'right' | 'justify' }
  | { kind: 'table'; rows: string[][]; header?: boolean };
export interface OfficeWorkbookSheet {
  name: string;
  rows: OfficeCellValue[][];
  header?: boolean;
  widths?: number[];
  numberFormats?: Record<string, string>;
  freezeRows?: number;
}
export type OfficeSlideObject =
  | { kind: 'text'; text: string; x: number; y: number; width: number; height: number; fontSize?: number; fontFace?: string; bold?: boolean; color?: string; align?: 'left' | 'center' | 'right' }
  | { kind: 'table'; rows: string[][]; x: number; y: number; width: number; height?: number; fontSize?: number }
  | { kind: 'image'; path: string; x: number; y: number; width: number; height: number }
  | { kind: 'chart'; type: 'bar' | 'line' | 'pie' | 'area' | 'scatter'; series: { name: string; labels: string[]; values: number[] }[]; x: number; y: number; width: number; height: number };
export type OfficeCreateContent =
  | { format: 'docx'; title?: string; font?: string; blocks: OfficeDocumentBlock[] }
  | { format: 'xlsx'; sheets: OfficeWorkbookSheet[] }
  | { format: 'pptx'; title?: string; width?: number; height?: number; slides: { objects: OfficeSlideObject[]; notes?: string; background?: string }[] };
