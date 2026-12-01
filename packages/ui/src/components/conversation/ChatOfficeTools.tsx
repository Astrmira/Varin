import { useMemo, useState } from 'react';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { ThreadMaterialLinks } from '@/components/thread/ThreadMaterials';
import { ToolDisclosure, ToolStatus } from './ToolDisclosure';
import { ToolFileLink, ToolResultNotice } from './ChatResourceTools';
import { ToolHeadingText } from './ToolHeadingText';
import { toolRecord, toolText } from './toolInvocation';
import { subjectJoin, toolSubject } from './toolSubject';
import type { ToolViewProps } from './toolViewTypes';

const CHANGES_PER_PAGE = 24;

/** A file operation stays a file operation in the timeline, with its actual range and receipt. */
export function ChatOfficeTool({ call, execution, result, status, generating, output, details }: ToolViewProps) {
  const { t } = useI18n();
  const args = toolRecord(call.arguments), data = toolRecord(result?.details ?? execution?.result);
  const label = t(call.name === 'office_write' ? 'chat.dialogue.edit' : call.name === 'office_export' ? 'chat.toolAction.export'
    : call.name === 'office_render' ? 'office.reader.preview' : call.name === 'office_environment' ? 'chat.toolAction.inspect' : 'chat.dialogue.document');
  const sections = Array.isArray(data.sections) ? data.sections.map(toolRecord) : [];
  const objects = Array.isArray(data.objects) ? data.objects.map(toolRecord) : [];
  const path = toolText(data.path) || toolText(args.path), engine = toolRecord(data.engine);
  const changes = useMemo(() => Array.isArray(data.changes) ? data.changes.map(toolRecord) : [], [data.changes]);
  const changed = useMemo(() => changes.map(change => toolText(change.id)).filter(Boolean), [changes]);
  const [changePage, setChangePage] = useState(0);
  const lastPage = Math.max(0, Math.ceil(changes.length / CHANGES_PER_PAGE) - 1);
  const page = Math.min(changePage, lastPage);
  const start = page * CHANGES_PER_PAGE;
  const end = Math.min(start + CHANGES_PER_PAGE, changes.length);
  const openFile = toolRecord(data.openFile);
  return <ToolDisclosure id={'tool:' + call.id} className="tool-file-activity group">
    <summary className="tool-resource-summary">
      <Icon name="file-text" className="size-3.5 shrink-0" />
      <ToolHeadingText label={label} subject={toolSubject(call, data, t)} receipt={toolText(data.format).toUpperCase()} />
      <ToolStatus status={status} generating={generating} /><Icon name="arrow-right-s" className="tool-disclosure-chevron size-3.5" />
    </summary>
    <div className="tool-file-results min-w-0">
      {path && !generating && <ToolFileLink callId={call.id} path={path} office={changed.length ? { changed } : undefined} />}
      <ThreadMaterialLinks data={data} />
      <ToolResultNotice data={data} status={status} />
      {data.requiresRecalculation === true && <p className="typography-micro text-muted-foreground">
        {t('office.reader.needsRecalculation')}
        {data.recalculationAvailable === false && <> · {t('office.reader.recalculationUnavailable')}</>}
      </p>}
      {data.invalidatedSignature === true && <p className="typography-micro text-muted-foreground">{t('office.reader.signatureChanged')}</p>}
      {data.removedMacros === true && <p className="typography-micro text-muted-foreground">{t('office.reader.macrosRemoved')}</p>}
      {typeof openFile.application === 'string' && <p className="typography-micro text-muted-foreground">
        {t('office.reader.openFileMarker')} · {subjectJoin(openFile.application, openFile.owner)}
      </p>}
      {Boolean(engine.name || engine.version) && <p className="typography-micro text-muted-foreground">{subjectJoin(engine.name, engine.version)}</p>}
      {path && changes.length > 0 && <div className="tool-result-scroll space-y-1" data-conversation-tool-scroll="true">
        {changes.slice(start, end).map(change => {
          const id = toolText(change.id);
          return <div key={id} className="min-w-0 py-1">
            <ToolFileLink callId={call.id} path={path} label={subjectJoin(change.section, id)}
              office={change.after && id.includes(':') ? { objectId: id, changed } : { changed }} />
            {typeof change.before === 'string' && <p className="break-words typography-micro text-muted-foreground line-through">{change.before}</p>}
            {typeof change.after === 'string' && <p className="break-words typography-meta">{change.after}</p>}
          </div>;
        })}
        {(lastPage > 0 || typeof data.changeCount === 'number' && data.changeCount > changes.length) && <div className="flex items-center justify-between gap-2 py-1">
          <span className="typography-micro text-muted-foreground">{start + 1}–{end} / {typeof data.changeCount === 'number' ? data.changeCount : changes.length}</span>
          {lastPage > 0 && <div className="flex items-center gap-2">
            <button type="button" className="tool-text-button" disabled={page === 0} onClick={() => setChangePage(page - 1)}>{t('office.reader.previous')}</button>
            <button type="button" className="tool-text-button" disabled={page === lastPage} onClick={() => setChangePage(page + 1)}>{t('office.reader.next')}</button>
          </div>}
        </div>}
      </div>}
      {(objects.length > 0 || sections.length > 0) && <div className="tool-result-scroll" data-conversation-tool-scroll="true">
        {objects.length ? objects.map((item, index) => <div key={toolText(item.id) || index} className="mb-2 min-w-0 whitespace-pre-wrap break-words typography-meta">
          {item.address ? <span className="mr-2 font-mono text-muted-foreground">{toolText(item.address)}</span> : null}
          {typeof item.text === 'string' ? item.text : item.formula ? `=${toolText(toolRecord(item.formula).text)}` : String(item.value ?? '')}
          {Array.isArray(item.rows) && <table className="w-full table-fixed border-collapse"><tbody>{item.rows.map((row, rowIndex) => <tr key={rowIndex}>
            {(Array.isArray(toolRecord(row).cells) ? toolRecord(row).cells as unknown[] : []).map((cell, cellIndex) => <td key={cellIndex} className="break-words border border-border/50 p-2 align-top">{toolText(toolRecord(cell).text)}</td>)}
          </tr>)}</tbody></table>}
        </div>) : sections.map(item => <div key={toolText(item.id)} className="break-words typography-meta">{toolText(item.name)}</div>)}
      </div>}
      {status === 'error' && output}{details}
    </div>
  </ToolDisclosure>;
}
