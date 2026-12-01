import { expect, it } from 'vitest';
import AdmZip from 'adm-zip';
import { OfficePackage } from './package.js';
import { createOfficeFile } from './create.js';
import { officeChanges, officeComparison, projectOffice } from './projection.js';
import { identifyOfficeFile } from './formats.js';

const noImage = async (): Promise<Buffer> => { throw new Error('No image was requested'); };

it('keeps Word anchors stable through a template copy, tracked edits, and comments', async () => {
  const original = await createOfficeFile({ format:'docx', blocks:[{kind:'paragraph', text:'第一条，原始条款。'}] }, noImage);
  const template = new OfficePackage(original).edit([{
    action:'insert_paragraph', afterId:'document:p:1', text:'第二条，付款期限 30 日。',
  }], { output:'dotx' });
  expect(identifyOfficeFile(template.bytes)).toBe('dotx');
  const id = template.insertedAnchors[0]!;
  const document = new OfficePackage(template.bytes);
  const before = officeComparison(document);
  const result = document.edit([
    { action:'replace_text', objectId:id, oldText:'30', newText:'45', trackChanges:true },
    { action:'add_comment', objectId:id, text:'已与财务确认。' },
  ], { revisionVerified:false, author:'审核助手', date:'2026-12-01T08:00:00Z', output:'docx' });
  expect(identifyOfficeFile(result.bytes)).toBe('docx');
  const reopened = new OfficePackage(result.bytes);
  expect(reopened.read({ objectId:id }).objects?.[0]).toMatchObject({
    anchor:id, text:'第二条，付款期限 45 日。',
    style:{ revisions:expect.arrayContaining([
      { kind:'ins', text:'45', author:'审核助手' },
      { kind:'del', text:'30', author:'审核助手' },
    ]) },
  });
  expect(projectOffice(reopened, { view:'text' }).text).toContain('已与财务确认。');
  expect(officeChanges(before, officeComparison(reopened)).find(change => change.id === id)?.after).toContain('45');
  const rejected = new OfficePackage(reopened.edit([{ action:'resolve_revisions', decision:'reject', author:'审核助手' }]).bytes);
  expect(rejected.read({ objectId:id }).objects?.[0]?.text).toBe('第二条，付款期限 30 日。');
});

it('projects a dated worksheet as rows and fills mixed A1 references without rewriting quoted text', async () => {
  const bytes = await createOfficeFile({ format:'xlsx', sheets:[{name:'汇总',
    rows:[['日期','现金','合计'],[45291,2,{formula:'$B2+B$2+LEN("A1")'}],[45292,3],[45293,4]],
    numberFormats:{ A:'yyyy-mm-dd' },
  }] }, noImage);
  const document = new OfficePackage(bytes);
  const result = document.edit([{action:'fill_formula',sheet:'汇总',from:'C2',range:'C2:C4'}], { revisionVerified:false });
  const reopened = new OfficePackage(result.bytes);
  expect(reopened.read({section:'汇总',range:'C4'}).objects?.[0]?.formula?.text).toBe('$B4+B$2+LEN("A1")');
  const body = projectOffice(reopened, { view:'text', position:{kind:'range', range:'汇总!A2:C4'} }).text;
  expect(body).toContain('2023-12-31');
  expect(body).toContain('C2:C4: =$B2+B$2+LEN("A1") (relative fill)');
});

it('copies a slide with independent chart and workbook data while retaining speaker notes', async () => {
  const bytes = await createOfficeFile({ format:'pptx', slides:[{ notes:'本期汇报',objects:[
    {kind:'chart',type:'bar',series:[{name:'收入',labels:['A','B'],values:[10,20]}],x:1,y:2,width:8,height:4},
  ]}] }, noImage);
  const duplicate = new OfficePackage(new OfficePackage(bytes).edit([{action:'edit_slide',slide:'Slide 1',operation:'copy'}]).bytes);
  const sections = duplicate.sections();
  expect(sections).toHaveLength(2);
  const charts = sections.map(section => duplicate.read({section:section.id}).objects!.find(object => object.kind === 'chart')!);
  expect(charts[0]!.references?.[0]?.target).not.toBe(charts[1]!.references?.[0]?.target);
  expect(duplicate.read({section:sections[1]!.id}).objects?.find(object => object.kind === 'notes')?.text).toBe('本期汇报');
  const updated = new OfficePackage(duplicate.edit([{ action:'update_chart',objectId:charts[1]!.anchor!,series:[{name:'收入',categories:['A','B'],values:[30,40]}] }], { revisionVerified:false }).bytes);
  const series = updated.sections().map(section => updated.read({section:section.id}).objects!.find(object => object.kind === 'chart')?.chart?.series[0]?.values);
  expect(series).toEqual([[10,20],[30,40]]);
  const changed = updated.edit([{ action:'update_chart', objectId:charts[1]!.anchor!, series:[
    {name:'收入',categories:['A','B','C'],values:[30,40,50]}, {name:'预算',categories:['A','B','C'],values:[32,41,48]},
  ] }], { revisionVerified:false });
  const reopened = new OfficePackage(changed.bytes);
  const copiedChart = reopened.read({ objectId: charts[1]!.anchor! }).objects![0]!.chart!;
  expect(copiedChart.series.map(item => [item.name,item.categories,item.values])).toEqual([
    ['收入',['A','B','C'],[30,40,50]], ['预算',['A','B','C'],[32,41,48]],
  ]);
  const slidePart = charts[1]!.references![0]!.target;
  const zip = new AdmZip(changed.bytes);
  const relative = zip.readAsText(slidePart.replace(/(\/[^/]+)$/, '/_rels$1.rels')).match(/Target="\.\.\/embeddings\/([^"]+)"/)?.[1];
  const embedded = new OfficePackage(zip.getEntry(`ppt/embeddings/${relative}`)!.getData());
  const dataSheet = embedded.sections().find(section => section.name.startsWith('Varin Chart'))!;
  const formula = copiedChart.series[1]!.formulas.at(-1)!;
  expect(formula).toBe(`'${dataSheet.name}'!$D$2:$D$4`);
  expect(embedded.read({ section:dataSheet.id, range:'D1:D4' }).objects?.map(item=>item.value)).toEqual(['预算',32,41,48]);
  const shorter = new OfficePackage(reopened.edit([{ action:'update_chart', objectId:charts[1]!.anchor!, series:[
    {name:'收入',categories:['A'],values:[60]},
  ] }]).bytes);
  expect(shorter.read({ objectId: charts[1]!.anchor! }).objects![0]!.chart!.series.map(item => item.values)).toEqual([[60]]);
});

it('resolves formatting, paragraph marks and both ends of a tracked move by Word author or object', async () => {
  const bytes = await createOfficeFile({ format:'docx', blocks:[{kind:'paragraph', text:'Base'}] }, noImage);
  const zip = new AdmZip(bytes), part = 'word/document.xml';
  const content = `<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:pPrChange w:id="1" w:author="A"><w:pPr><w:pStyle w:val="Normal"/></w:pPr></w:pPrChange></w:pPr>
    <w:r><w:rPr><w:b/><w:rPrChange w:id="2" w:author="A"><w:rPr><w:i/></w:rPr></w:rPrChange></w:rPr><w:t>Styled</w:t></w:r></w:p>
    <w:p><w:pPr><w:rPr><w:del w:id="3" w:author="B"/></w:rPr></w:pPr><w:r><w:t>Left </w:t></w:r></w:p>
    <w:p><w:r><w:t>right</w:t></w:r></w:p>
    <w:p><w:moveFromRangeStart w:id="4" w:name="relocation"/><w:moveFrom w:id="5" w:author="A"><w:r><w:delText>Move</w:delText></w:r></w:moveFrom><w:moveFromRangeEnd w:id="4"/></w:p>
    <w:p><w:moveToRangeStart w:id="6" w:name="relocation"/><w:moveTo w:id="7" w:author="A"><w:r><w:t>Move</w:t></w:r></w:moveTo><w:moveToRangeEnd w:id="6"/></w:p>`;
  zip.updateFile(part, Buffer.from(zip.readAsText(part).replace(/<w:p>.*?<\/w:p>/s, content)));
  const rejected = new OfficePackage(zip.toBuffer()).edit([{ action:'resolve_revisions', author:'A', decision:'reject' }]);
  const reverted = new AdmZip(rejected.bytes).readAsText(part);
  expect(reverted).toContain('<w:pStyle w:val="Normal"/>');
  expect(reverted).toContain('<w:rPr><w:i/></w:rPr>');
  expect(reverted.match(/<w:t(?: [^>]+)?>Move<\/w:t>/g)).toHaveLength(1);
  expect(reverted).not.toMatch(/<w:move(?:From|To)/);
  expect(reverted).toContain('w:author="B"');
  const accepted = new OfficePackage(rejected.bytes).edit([{ action:'resolve_revisions', objectId:'document:p:2', decision:'accept' }]);
  expect(new OfficePackage(accepted.bytes).read({ objectId:'document:p:2' }).objects?.[0]?.text).toBe('Left right');
});

it('edits Word text across styled runs and preserves unrelated package parts and table structure', async () => {
  const generated = await createOfficeFile({ format: 'docx', blocks: [
    { kind: 'paragraph', heading: 1, runs: [{ text: 'Original ', bold: true }, { text: 'heading', italic: true }] },
    { kind: 'table', header: true, rows: [['Name', 'Value'], ['Revenue', '100']] },
    { kind: 'paragraph', text: 'Conclusion' },
  ] }, noImage);
  const template = new AdmZip(generated);
  template.addFile('customXml/item1.xml', Buffer.from('<custom>preserve me</custom>'));
  const bytes = template.toBuffer(), document = new OfficePackage(bytes);
  const content = document.read({ view: 'content' }).objects!;
  expect(content.map(object => object.kind)).toEqual(['paragraph', 'table', 'paragraph']);
  expect(document.read({ view: 'find', query: 'Revenue' }).objects?.[0]?.kind).toBe('table');
  const edited = document.edit([{ action: 'replace_text', objectId: content[0]!.id, oldText: 'Original heading', newText: 'Updated heading' }]);
  const after = new OfficePackage(edited.bytes).read({ view: 'content' }).objects!;
  expect(after[0]!.text).toBe('Updated heading');
  expect(after[1]!.rows).toEqual(content[1]!.rows);
  const output = new AdmZip(edited.bytes);
  for (const part of ['word/styles.xml', '[Content_Types].xml', 'customXml/item1.xml']) expect(output.getEntry(part)!.getData()).toEqual(template.getEntry(part)!.getData());
  expect(output.getEntry('word/document.xml')!.getData().toString()).toContain('<w:b');
  expect(new OfficePackage(edited.bytes).read({ objectId: after[1]!.rows![1]!.cells[0]!.objectIds[0]! }).objects?.[0]?.text).toBe('Revenue');
});

it('keeps workbook formulas distinct from their stored results and invalidates dependent caches on a cell edit', async () => {
  const generated = await createOfficeFile({ format: 'xlsx', sheets: [{ name: 'Data', rows: [['Value', 'Total'], [2, { formula: 'A2*3' }]], numberFormats: { B: '0.00' } }] }, noImage);
  const template = new AdmZip(generated);
  const part = 'xl/worksheets/sheet1.xml';
  template.updateFile(part, Buffer.from(template.getEntry(part)!.getData().toString().replace('<f>A2*3</f>', '<f>A2*3</f><v>6</v>')));
  template.addFile('xl/charts/kept.xml', Buffer.from('<chart>untouched</chart>'));
  const document = new OfficePackage(template.toBuffer());
  expect(document.read({ view: 'content', section: 'Data', range: 'B2' }).objects?.[0]).toMatchObject({ formula: { text: 'A2*3' }, cachedValue: 6, calculation: 'stored-unverified' });
  const edited = document.edit([{ action: 'set_cells', sheet: 'Data', start: 'A2', values: [[4]], numberFormat: '0.0' }]);
  const after = new OfficePackage(edited.bytes);
  expect(after.read({ section: 'Data', range: 'A2' }).objects?.[0]).toMatchObject({ value: 4, style: { numberFormat: '0.0' } });
  expect(after.read({ section: 'Data', range: 'B2' }).objects?.[0]).toMatchObject({ formula: { text: 'A2*3' }, cachedValue: null, calculation: 'needs-recalculation' });
  expect(edited.requiresRecalculation).toBe(true);
  expect(new AdmZip(edited.bytes).getEntry('xl/charts/kept.xml')!.getData()).toEqual(template.getEntry('xl/charts/kept.xml')!.getData());
});

it('creates editable presentation charts and changes one text shape without rebuilding its chart or embedded workbook', async () => {
  const bytes = await createOfficeFile({ format: 'pptx', slides: [{ notes: 'Speaker notes', objects: [
    { kind: 'text', text: 'Original title', x: 1, y: 0.4, width: 8, height: 1, fontSize: 30 },
    { kind: 'chart', type: 'bar', series: [{ name: 'Revenue', labels: ['A', 'B'], values: [10, 20] }], x: 1, y: 2, width: 8, height: 4 },
  ] }] }, noImage);
  const before = new AdmZip(bytes), document = new OfficePackage(bytes);
  expect(document.read({ view: 'content' }).objects?.find(object => object.kind === 'chart')?.chart?.series[0]).toMatchObject({ name: 'Revenue', categories: ['A', 'B'], values: [10, 20] });
  const title = document.read({ view: 'content' }).objects!.find(object => object.text === 'Original title')!;
  const edited = document.edit([{ action: 'set_text', objectId: title.id, text: 'Updated title' }, { action: 'move_shape', objectId: title.id, x: 0.5 }]);
  expect(new OfficePackage(edited.bytes).read({ view: 'content' }).objects).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'Updated title', geometry: expect.objectContaining({ x: 0.5 }) })]));
  const output = new AdmZip(edited.bytes);
  const preserved = before.getEntries().filter(entry => entry.entryName.startsWith('ppt/charts/') || entry.entryName.startsWith('ppt/embeddings/'));
  expect(preserved.length).toBeGreaterThan(1);
  for (const entry of preserved) expect(output.getEntry(entry.entryName)!.getData()).toEqual(entry.getData());
});

it('reports the OOXML part when the XML parser rejects malformed content', () => {
  const archive = new AdmZip();
  archive.addFile('word/document.xml', Buffer.from('<broken'));
  expect(() => new OfficePackage(archive.toBuffer()).read({ view: 'content' }))
    .toThrow('Cannot parse document part word/document.xml');
});

it('creates a presentation with an embedded PNG and rejects unsupported image bytes', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const content = { format: 'pptx' as const, slides: [{ objects: [
    { kind: 'image' as const, path: 'figure.png', x: 1, y: 2, width: 3, height: 4 },
  ] }] };
  const requested: string[] = [];
  const bytes = await createOfficeFile(content, async path => { requested.push(path); return png; });
  expect(requested).toEqual(['figure.png']);
  const archive = new AdmZip(bytes);
  const image = archive.getEntries().find(entry => entry.entryName.startsWith('ppt/media/') && entry.entryName.endsWith('.png'));
  expect(image?.getData()).toEqual(png);
  const relations = archive.readAsText('ppt/slides/_rels/slide1.xml.rels');
  expect(relations).toContain(`../media/${image!.entryName.split('/').pop()}`);
  expect(archive.readAsText('ppt/slides/slide1.xml')).toContain('<p:pic>');
  await expect(createOfficeFile(content, async () => Buffer.from('not an image')))
    .rejects.toThrow('Unsupported presentation image format: figure.png');
});
