import type { JsonObject, VarinExtensionServiceProvision } from '@varin/extension-contract';

export const VARIN_BUILTIN_OFFICE_EXTENSION_ID = 'varin.builtin.office';
export const OFFICE_CAPABILITY = 'office.files';
const text = { type: 'string', minLength: 1 }, string = { type: 'string' }, number = { type: 'number' };
const positive = { type: 'number', exclusiveMinimum: 0 }, integer = { type: 'integer', minimum: 0 };
const object = (properties: JsonObject, required: string[] = []): JsonObject => ({ type: 'object', additionalProperties: false, properties, required });
const array = (items: JsonObject): JsonObject => ({ type: 'array', items });
const rows = array(array(string));
const values = array(array({ anyOf: [string, number, { type: 'boolean' }, { type: 'null' }, object({ formula: text }, ['formula'])] }));
const geometry = { x: number, y: number, width: positive, height: positive };
const create: JsonObject = { oneOf: [
  object({ format: { const: 'docx' }, title: text, font: text, blocks: array({ oneOf: [
    object({ kind: { const: 'paragraph' }, text: string, runs: array(object({ text: string, bold: { type: 'boolean' }, italic: { type: 'boolean' }, font: text, size: positive, color: text }, ['text'])),
      heading: { type: 'integer', minimum: 1, maximum: 9 }, bullet: { type: 'boolean' }, style: text, alignment: { enum: ['left', 'center', 'right', 'justify'] } }, ['kind']),
    object({ kind: { const: 'table' }, rows, header: { type: 'boolean' } }, ['kind', 'rows']),
  ] }) }, ['format', 'blocks']),
  object({ format: { const: 'xlsx' }, sheets: array(object({ name: text, rows: values, header: { type: 'boolean' }, widths: array(positive),
    numberFormats: { type: 'object', additionalProperties: string }, freezeRows: integer }, ['name', 'rows'])) }, ['format', 'sheets']),
  object({ format: { const: 'pptx' }, title: text, width: positive, height: positive, slides: array(object({ background: text, notes: string, objects: array({ oneOf: [
    object({ kind: { const: 'text' }, text: string, ...geometry, fontSize: positive, fontFace: text, bold: { type: 'boolean' }, color: text, align: { enum: ['left', 'center', 'right'] } }, ['kind', 'text', 'x', 'y', 'width', 'height']),
    object({ kind: { const: 'table' }, rows, ...geometry, fontSize: positive }, ['kind', 'rows', 'x', 'y', 'width']),
    object({ kind: { const: 'image' }, path: text, ...geometry }, ['kind', 'path', 'x', 'y', 'width', 'height']),
    object({ kind: { const: 'chart' }, type: { enum: ['bar', 'line', 'pie', 'area', 'scatter'] }, ...geometry,
      series: array(object({ name: text, labels: array(string), values: array(number) }, ['name', 'labels', 'values'])) }, ['kind', 'type', 'series', 'x', 'y', 'width', 'height']),
  ] }) }, ['objects'])) }, ['format', 'slides']),
] };
const edits = array({ oneOf: [
  object({ action: { const: 'replace_text' }, objectId: text, oldText: text, newText: string, all: { type: 'boolean' } }, ['action', 'objectId', 'oldText', 'newText']),
  object({ action: { const: 'set_text' }, objectId: text, text: string }, ['action', 'objectId', 'text']),
  object({ action: { const: 'insert_paragraph' }, afterId: text, text: string, style: text }, ['action', 'afterId', 'text']),
  object({ action: { const: 'set_cells' }, sheet: text, start: text, values, numberFormat: text, copyStyleFrom: text }, ['action', 'sheet', 'start', 'values']),
  object({ action: { const: 'add_sheet' }, name: text }, ['action', 'name']),
  object({ action: { const: 'move_shape' }, objectId: text, ...geometry }, ['action', 'objectId']),
] });
const index = { type: 'integer', minimum: 1 };
const action = (name: string, properties: JsonObject, required: string[] = []) =>
  object({ action: { const: name }, ...properties }, ['action', ...required]);
const changes = [
  { ...action('replace_text', { objectId:text, section:text, oldText:text, newText:string, all:{type:'boolean'}, trackChanges:{type:'boolean'} }, ['oldText','newText']),
    oneOf:[{required:['objectId']},{required:['section']}] },
  action('set_text', {objectId:text,text:string,trackChanges:{type:'boolean'}}, ['objectId','text']),
  action('insert_paragraph', {afterId:text,text:string,style:text,before:{type:'boolean'}}, ['afterId','text']),
  action('insert_table', {afterId:text,rows,before:{type:'boolean'}}, ['afterId','rows']),
  ...((edits.items as JsonObject).oneOf as JsonObject[]).slice(3),
  action('delete_object', {objectId:text}, ['objectId']),
  action('edit_table_row', {objectId:text,row:index,operation:{enum:['insert','delete']},cells:array(string)}, ['objectId','row','operation']),
  action('set_table_cell', {objectId:text,row:index,column:index,text:string}, ['objectId','row','column','text']),
  action('add_comment', {objectId:text,text,selection:text}, ['objectId','text']),
  action('resolve_revisions', {objectId:text,decision:{enum:['accept','reject']},author:text}, ['decision']),
  action('format_paragraph', {objectId:text,style:text}, ['objectId','style']),
  action('format_text', {objectId:text,selection:text,bold:{type:'boolean'},italic:{type:'boolean'},
    color:{type:'string',pattern:'^[0-9A-Fa-f]{6}$'},highlight:{enum:['yellow','green','cyan','magenta','blue','red','darkBlue','darkCyan','darkGreen','darkMagenta','darkRed','darkYellow','darkGray','lightGray','black','white','none']}}, ['objectId','selection']),
  action('clear_cells', {sheet:text,range:text}, ['sheet','range']),
  action('fill_formula', {sheet:text,from:text,range:text}, ['sheet','from','range']),
  action('append_table_rows', {sheet:text,table:text,values}, ['sheet','table','values']),
  action('edit_slide', {slide:text,operation:{enum:['copy','move','delete']},index}, ['slide','operation']),
  action('add_slide', {layout:text,placeholders:{type:'object',additionalProperties:string},index}, ['layout','placeholders']),
  action('replace_image', {objectId:text,path:text}, ['objectId','path']),
  action('update_chart', {objectId:text,series:array(object({name:text,categories:array(string),values:array(number)},['name','categories','values']))}, ['objectId','series']),
  action('update_fields', {}),
  action('shift_sheet', {sheet:text,axis:{enum:['rows','columns']},index,count:index,operation:{enum:['insert','delete']}}, ['sheet','axis','index','count','operation']),
  action('rename_sheet', {sheet:text,name:text}, ['sheet','name']),
  action('sort_range', {sheet:text,range:{type:'string',pattern:'^\\$?[A-Za-z]{1,3}\\$?[1-9][0-9]*(?::\\$?[A-Za-z]{1,3}\\$?[1-9][0-9]*)?$'},column:index,descending:{type:'boolean'},header:{type:'boolean'}}, ['sheet','range','column']),
  action('refresh_pivot', {sheet:text,name:text}, ['sheet','name']),
  action('chart_source', {sheet:text,chart:text,range:{type:'string',pattern:'^\\$?[A-Za-z]{1,3}\\$?[1-9][0-9]*(?::\\$?[A-Za-z]{1,3}\\$?[1-9][0-9]*)?$'}}, ['sheet','chart','range']),
];
const source: JsonObject = { path: text, snapshotId: text, ref: text };
const location = { ...text, description: 'Optional file location returned by work_locations.' };
const exactlyOneSource = { oneOf: [{ required: ['path'] }, { required: ['snapshotId'] }, { required: ['ref'] }] };
const declaration = (method: string, description: string, inputSchema: JsonObject, operation: 'read' | 'effect' = 'read', physical = false, version = 1): VarinExtensionServiceProvision => ({
  id: `varin.office.${method}`, version,
  tool: { name: `office_${method}`, description, inputSchema, operation, completion: 'result', outputSchema: { type: 'object' },
    disclosure: { summary: ({read:'Read Office structure, paragraphs, cells, shapes and revision-bound objects.',write:'Create, replace or edit DOCX, XLSX and PPTX files.',render:'Render Office files through the available LibreOffice engine.',export:'Convert Office formats and recalculate spreadsheets through LibreOffice.',environment:'Inspect Office libraries, renderer availability and supported operations.'} as Record<string,string>)[method]!,
      aliases:['Office','办公','文档','表格','演示'], namespace:'office',
      ...(method === 'write' ? { operations: version >= 2 ? [
        {name:'create',description:'Create a new file with content or reuse an existing file as the base.',paths:['/oneOf/0','/oneOf/1']},
        {name:'replace',description:'Replace an existing file with new content.',paths:['/oneOf/2']},
        {name:'edit',description:'Edit the current file using anchors, worksheet addresses or original text.',paths:['/oneOf/3']},
        ...changes.map((change,index) => {
          const name = ((change as JsonObject).properties as Record<string,{const:string}>).action!.const;
          return {name:`edit.${name}`,description:`Office edit action ${name}.`,paths:['/oneOf/3',`/$defs/edits/items/oneOf/${index}`]};
        }),
      ] : [
        ...['create','replace'].flatMap((action,index) => [
          {name:action, description:`${action} an Office file; all content formats.`, paths:[`/oneOf/${index}`]},
          ...['docx','xlsx','pptx'].map((format,formatIndex) => ({name:`${action}.${format}`,description:`${action} ${format.toUpperCase()} content.`,paths:[`/oneOf/${index}`,`/$defs/content/oneOf/${formatIndex}`]})),
        ]),
        {name:'edit',description:'Edit an existing revision; all supported edit actions.',paths:['/oneOf/2']},
        ...['replace_text','set_text','insert_paragraph','set_cells','add_sheet','move_shape'].map((action,index) => ({name:`edit.${action}`,description:`Edit action ${action}.`,paths:['/oneOf/2',`/$defs/edits/items/oneOf/${index}`]})),
      ] } : {}) },
    ...(physical ? { requirements: { source: 'physical' as const, process: false } } : {}) },
});

const officeTools = [
  declaration('read', 'Read DOCX, XLSX or PPTX structure from a fixed attachment ref, file path on the source Host or fixed snapshotId. Overview lists sections; content returns paragraphs, cells, shapes and notes with revision-bound object IDs. Select a section, objectId, worksheet range or query; offset/limit continue results. Formulas and cached values are distinct; a stored cache is not a new calculation. Use document_read for PDF pages.', {
    ...object({ ...source, view: { enum: ['overview', 'content', 'find'] }, section: text, objectId: text, range: text, query: text, offset: integer, limit: { type: 'integer', minimum: 1 } }), ...exactlyOneSource,
  }),
  declaration('write', 'Create an editable Office file or edit an existing revision in place. edit and replace accept the file ref from office_read as path and keeps its original version; raw paths require expectedRevision; object IDs belong to that revision. Text edits preserve surrounding runs and unrelated package parts. Worksheet edits clear stale formula caches and request recalculation; office_export through LibreOffice performs actual recalculation. PPTX coordinates are inches, DOCX font sizes are points. create only writes a missing path; replace explicitly replaces a known revision with new content.', { $defs:{content:create,edits}, oneOf: [
    object({ action: { const: 'create' }, path: text, content: {$ref:'#/$defs/content'} }, ['action', 'path', 'content']),
    object({ action: { const: 'replace' }, path: text, expectedRevision: text, content: {$ref:'#/$defs/content'} }, ['action', 'path', 'content']),
    object({ action: { const: 'edit' }, path: text, expectedRevision: text, edits:{$ref:'#/$defs/edits'} }, ['action', 'path', 'edits']),
  ] }, 'effect', true),
  declaration('render', 'Render real Office pages through the Host’s available LibreOffice engine and return a PDF snapshot or actual page images. Reuse the returned PDF snapshotId with document_read for additional pages. Rendering availability is independent of structure reading and local edits; office_environment reports the installed engine.', {
    ...object({ ...source, page: { type: 'integer', minimum: 1 }, scale: positive }), ...exactlyOneSource,
  }),
  declaration('export', 'Convert an input Office file (ref, sourcePath or snapshotId, exactly one) using LibreOffice and save it to the separate output destination path. Exporting XLSX to XLSX also recalculates formulas. expectedRevision is required to replace an existing destination; omitting it creates a new file. The result identifies the engine and the committed file revision.', { ...object({
    ref: { ...text, description: 'Input fixed attachment reference.' },
    sourcePath: { ...text, description: 'Input file path on the source Host, absolute for a live device or relative to its working directory; choose sourcePath or snapshotId.' },
    snapshotId: { ...text, description: 'Input snapshot; choose snapshotId or sourcePath.' },
    path: { ...text, description: 'Output destination file path, distinct from the input sourcePath or snapshotId.' },
    expectedRevision: text, format: { enum: ['pdf', 'docx', 'xlsx', 'pptx', 'csv'] },
  }, ['path', 'format']), oneOf: [{ required: ['sourcePath'] }, { required: ['snapshotId'] }, { required: ['ref'] }] } as JsonObject, 'effect', true),
  declaration('environment', 'Inspect the reusable Office environment: available format operations, bundled library module paths for JavaScript work, and the actual local LibreOffice renderer. Advanced application operations are available through computer_office on supported connected desktops; process and script tools remain usable for tasks beyond these format operations.', object({})),
  declaration('write', 'Create, edit or replace Word, Excel or PowerPoint files. Create with content, or copy from base with optional edits. Edit by stable object ID, worksheet cell or range, or section and original text. Use the document_read file ref as path or its revision as expectedRevision to replace a file or edit it using positional object IDs. Pin a base path with base.expectedRevision. Positional IDs on a copy need a pinned base path, base.ref or base.snapshotId. Word text edits support trackChanges and comments. Returns the saved revision and a change preview.', {
    $defs: {content:create, edits:array({oneOf:changes})},
    oneOf: [
      action('create',{path:text,content:{$ref:'#/$defs/content'}},['path','content']),
      action('create',{path:text,base:{...object({...source,expectedRevision:text}),...exactlyOneSource},edits:{$ref:'#/$defs/edits'}},['path','base']),
      action('replace',{path:text,expectedRevision:text,content:{$ref:'#/$defs/content'}},['path','content']),
      action('edit',{path:text,expectedRevision:text,edits:{$ref:'#/$defs/edits'}},['path','edits']),
    ],
  },'effect',true,2),
  declaration('export', 'Convert an Office file to an output path or recalculate a spreadsheet. Select one input with ref, sourcePath or snapshotId. Supply expectedRevision when replacing an existing output. The result reports the engine and saved revision.', {
    ...object({ ref:text, sourcePath:text, snapshotId:text, path:text, expectedRevision:text,
      format:{enum:['pdf','docx','xlsx','pptx','csv','doc','xls','ppt','odt','ods','odp','rtf','xlsb']},
    }, ['path','format']),
    oneOf:[{required:['ref']},{required:['sourcePath']},{required:['snapshotId']}],
  },'effect',true,2),
] as const;

// Version 2 remains available to already frozen runs. Version 3 adds a location
// to the model-facing schema without changing the operation or output contract.
const locatedOfficeWrites = officeTools.filter(service => service.version === 2).map(service => {
  const tool = service.tool!;
  const schema = tool.inputSchema as JsonObject;
  const withLocation = (branch: JsonObject): JsonObject => ({
    ...branch, properties: { ...branch.properties as JsonObject, location },
  });
  const inputSchema = service.id === 'varin.office.write'
    ? { ...schema, oneOf: (schema.oneOf as JsonObject[]).map(withLocation) }
    : withLocation(schema);
  return { ...service, version: 3, tool: { ...tool, inputSchema } };
});

export const OFFICE_TOOL_DECLARATIONS = [...officeTools, ...locatedOfficeWrites] as const;
