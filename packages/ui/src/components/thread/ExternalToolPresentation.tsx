import React from 'react';
import { externalToolText, presentExternalTool, type ExternalItem, type ExternalToolObservation } from '@varin/application-client';
import { useI18n } from '@/lib/i18n';
import { openExternalUrl } from '@/lib/url';
import type { ParsedFileReference } from '@/components/chat/fileReferenceParser';
import { ChatFileChangePreview } from '@/components/conversation/ChatFileChangePreview';
import { ChatProcessTool } from '@/components/conversation/ChatProcessTool';
import { ToolTextResult } from '@/components/conversation/ChatToolResultPreview';
import { ToolHeadingText } from '@/components/conversation/ToolHeadingText';
import { ToolStep, WorkButton } from '@/components/conversation/WorkProcessParts';
import { projectExternalFileChanges } from '@/components/conversation/fileChangePreview';
import { toolStepIcon, toolStepName } from '@/components/conversation/toolLabels';
import { Icon } from '@/components/icon/Icon';
import { ExternalObservedContent } from './ExternalObservedContent';
import { PartialJson } from '@/lib/interactive-ui/partial-json';

const nativeName = {
  read: 'file_read', search: 'file_search', file_change: 'file_edit',
  command: 'process_spawn', web: 'webfetch', agent: 'dispatch', other: '',
} as const;

function targetLabel(tool: ExternalToolObservation) {
  return [tool.path, tool.pattern, tool.url].filter(Boolean).join(' · ');
}

function details(tool: ExternalToolObservation) {
  return <div className="work-raw">
    <p>{tool.name}</p>
    {[tool.input, tool.output].map((value, index) => value === undefined ? null :
      <ToolTextResult key={index} text={typeof value === 'string' ? value : JSON.stringify(value, null, 2)} />)}
  </div>;
}

function ToolTargets({ tool, openFile }: {
  tool: ExternalToolObservation; openFile?: (file: ParsedFileReference) => void;
}) {
  const { t } = useI18n();
  return <>
    {tool.path && openFile && <button type="button" className="tool-file-link" title={tool.path} onClick={() => openFile({ path: tool.path! })}>
      <Icon name="file-code" className="size-3.5" /><span className="min-w-0 truncate">{tool.path}</span>
    </button>}
    {tool.url && <div className="work-panel-actions">
      <span className="min-w-0 break-all typography-meta">{tool.url}</span>
      {/^https?:\/\//i.test(tool.url) && <WorkButton onClick={() => void openExternalUrl(tool.url!)}>{t('chat.workProcess.openPage')}</WorkButton>}
    </div>}
  </>;
}

type Preview = Pick<ExternalItem, 'tool' | 'blocks'>;
export function ExternalToolPreview({ id, preview }: { id: string; preview: Preview }) {
  const { t } = useI18n();
  const observed = presentExternalTool({ id, ...preview });
  const tool = observed.tool;
  const files = React.useMemo(() => projectExternalFileChanges(observed.blocks ?? []), [observed.blocks]);
  if (!tool) return null;
  const name = nativeName[tool.category ?? 'other'];
  return <>
    <p className="thread-permission-subject"><ToolHeadingText label={name ? toolStepName(name, t) : tool.name} subject={targetLabel(tool)} /></p>
    {tool.command && <pre className="tool-command-line whitespace-pre-wrap break-all">{tool.command}</pre>}
    <ToolTargets tool={tool} />
    {files.map((file, index) => <ChatFileChangePreview key={index} previewId={id + ':' + index} file={file} phase="applying" openInitially />)}
  </>;
}

export function ExternalToolStep({ item, expanded, openFile, media }: {
  item: ExternalItem; expanded: boolean; openFile(file: ParsedFileReference): void; media?: React.ReactNode;
}) {
  const { t } = useI18n();
  const partial = React.useRef<{ raw: string; parser: PartialJson } | null>(null);
  const observed = React.useMemo(() => {
    const input = item.tool?.input;
    if (!item.tool || typeof input !== 'string' || !input.trimStart().startsWith('{')) {
      partial.current = null;
      return presentExternalTool(item);
    }
    if (!partial.current || !input.startsWith(partial.current.raw)) partial.current = { raw: '', parser: new PartialJson() };
    partial.current.parser.feed(input.slice(partial.current.raw.length));
    partial.current.raw = input;
    return presentExternalTool({ ...item, tool: { ...item.tool, input: partial.current.parser.value } });
  }, [item]);
  const files = React.useMemo(() => projectExternalFileChanges(observed.blocks ?? []), [observed.blocks]);
  const tool = observed.tool;
  if (!tool) return null;
  const status = tool.status === 'failed' ? 'error' : tool.status === 'running' ? 'running' : 'success';
  const name = nativeName[tool.category ?? 'other'];
  const output = item.text || externalToolText(tool.output);
  const structured = <><ExternalObservedContent blocks={observed.blocks} openFile={openFile} />{media}</>;
  if (tool.category === 'command') {
    const command = observed.blocks?.find(block => block.kind === 'command');
    return <ChatProcessTool call={{ type: 'toolCall', id: item.id, name, arguments: { command: tool.command ?? '' } }}
      cwd="" status={status} details={details(item.tool ?? tool)} output={structured}
      execution={{ toolCallId: item.id, name, args: {}, status, result: { chunks: [{ text: output }],
        process: command?.exitCode === undefined ? {} : { exitCode: command.exitCode } } }} />;
  }
  const diff = files.map((file, index) => <ChatFileChangePreview key={index} previewId={item.id + ':' + index}
    file={file} phase={status === 'error' ? 'failed' : status === 'running' ? 'applying' : 'applied'}
    onOpen={file.operation === 'delete' ? undefined : () => openFile({ path: file.path })} />);
  if (files.length && status === 'running') return <>{diff}{media}</>;
  return <ToolStep id={'tool:' + item.id} icon={name ? toolStepIcon(name) : 'code-box'} status={status}
    title={<ToolHeadingText label={name ? toolStepName(name, t) : tool.name} subject={targetLabel(tool)} />}
    raw={details(item.tool ?? tool)} initiallyExpanded={expanded}
    below={status === 'error' && output && <p className="work-step-error">{output}</p>}>
    {diff}
    <ToolTargets tool={tool} openFile={openFile} />
    {structured}
    {output && status !== 'error' && <ToolTextResult text={output} />}
  </ToolStep>;
}
