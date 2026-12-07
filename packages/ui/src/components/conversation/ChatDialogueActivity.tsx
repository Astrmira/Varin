import React from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useI18n } from '@/lib/i18n';
import { documentMotionLevel } from '@/lib/motion/preference';
import { springTransition, transitionFor } from '@/lib/motion/tokens';
import { FileChangeTrayContext, useFileChangeTray } from './fileChangeTray';
import { toolDisplayStatus, toolRecord, invocationData } from './toolInvocation';
import { fileChangePhase, isFileChangeTool } from './fileChangePreview';
import { toolStepIcon, toolStepName } from './toolLabels';
import { subjectJoin, toolSubject } from './toolSubject';
import { computerResultSummary } from './computerToolPresentation';
import { useToolTargets } from './toolTargetContext';
import { ChatToolQuoteGroup } from './ChatToolQuotes';
import { WorkProcessHeading, WorkStep } from './WorkProcessParts';
import { WorkRail } from './workProcessPresentation';
import type { DialogueActivity, DialogueProcess } from './chatDialogueProjection';
import type { ChatToolExecutionState, ChatToolResultMessage } from './types';
import { useOptionalConversationPresentation } from './ConversationContext';

const TRAY_GLIDE = springTransition('glide');
const GROUPABLE = new Set(['file_read', 'file_search', 'file_list']);

type ToolActivity = Extract<DialogueActivity, { kind: 'tool' }>;

export function ChatDialogueActivity({ process, executions, results, active, expanded: controlledOpen, onExpandedChange, renderActivity, renderCards }: {
  process: DialogueProcess; executions: Record<string, ChatToolExecutionState>; results: ReadonlyMap<string, ChatToolResultMessage>;
  active: boolean; expanded?: boolean; onExpandedChange?(open: boolean): void; renderActivity(item: DialogueActivity): React.ReactNode;
  renderCards?(cards: readonly ToolActivity[]): React.ReactNode;
}) {
  const { t } = useI18n();
  const targets = useToolTargets();
  const generation = useOptionalConversationPresentation()?.liveGeneration?.generation;
  const firstObserved = React.useRef<number | undefined>(undefined);
  if (active && firstObserved.current === undefined) firstObserved.current = generation?.startedAtMs || Date.now();
  const running = active && process.tail;
  const [choice, setChoice] = React.useState<{ running: boolean; open: boolean }>();
  const expanded = controlledOpen ?? (choice?.running === running ? choice.open : running);
  const toggle = () => { setChoice({ running, open: !expanded }); onExpandedChange?.(!expanded); };
  const tools = process.activities.filter((item): item is ToolActivity => item.kind === 'tool');
  const status = (item: ToolActivity) => toolDisplayStatus(results.get(item.call.id), executions[item.call.id], item.streaming);
  const groupable = (item: ToolActivity) => !item.cardLink && status(item) === 'success'
    && toolRecord(results.get(item.call.id)?.details ?? executions[item.call.id]?.result).missing !== true;
  const failed = (item: ToolActivity) => status(item) === 'error' || isFileChangeTool(item.call.name)
    && ['failed', 'partial'].includes(fileChangePhase(executions[item.call.id], results.get(item.call.id), item.streaming));
  const failures = tools.filter(failed).length;
  const workingFiles = tools.filter(item => !item.cardLink && isFileChangeTool(item.call.name)
    && ['generating', 'applying'].includes(fileChangePhase(executions[item.call.id], results.get(item.call.id), item.streaming))).map(item => item.id);
  const tray = useFileChangeTray(workingFiles, !running);
  const motionLevel = documentMotionLevel();
  const current = tools.filter(item => ['running', 'waiting', 'background', 'stopping'].includes(status(item))).at(-1) ?? process.activities.at(-1);
  let currentText = t(current?.kind === 'thinking' ? 'chat.dialogue.thinkingNow' : 'chat.workProcess.running');
  if (current?.kind === 'tool') {
    const { call } = current;
    const data = toolRecord(invocationData(results.get(call.id)?.details ?? executions[call.id]?.result, call));
    const args = toolRecord(call.arguments);
    currentText = subjectJoin(toolStepName(call.name, t), toolSubject(call, data, t, targets) || args.path || args.query,
      computerResultSummary(call.name, data, args, t));
  }
  const steps: DialogueActivity[][] = [];
  for (const item of process.activities) {
    const previous = steps.at(-1);
    const first = previous?.[0];
    if (first?.kind === 'tool' && item.kind === 'tool' && first.call.name === item.call.name && GROUPABLE.has(item.call.name)
        && groupable(item) && groupable(first)) previous!.push(item);
    else steps.push([item]);
  }
  const trayItems = !expanded && tray.batch ? tools.filter(item => tray.batch!.ids.includes(item.id)) : [];
  const hasLiveWork = running && process.activities.some(item => item.streaming || item.kind === 'tool' && ['running', 'waiting', 'stopping', 'background'].includes(status(item)));
  return <div className="work-process">
    <WorkProcessHeading expanded={expanded} active={running} count={process.activities.length} failures={failures}
      durationMs={process.startedAt !== undefined && process.finishedAt !== undefined ? process.finishedAt - process.startedAt : undefined}
      startedAt={process.startedAt ?? firstObserved.current} current={currentText} currentRunning={hasLiveWork} onToggle={toggle} />
    <AnimatePresence initial={false}>
      {expanded && <motion.div key="process" className="work-process-fold" initial={{ height: 0, opacity: 0 }}
        animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}
        transition={motionLevel === 'full' ? { duration: .3, ease: [.2, .7, .2, 1] } : { duration: 0 }}>
        <WorkRail.Provider value><ol className="work-rail">{steps.map((group, index) => {
          const first = group[0]!;
          return <li key={first.id} className="work-rail-item" data-last={index === steps.length - 1 || undefined}>
            {group.length === 1 || first.kind !== 'tool' ? renderActivity(first) : <ChatToolQuoteGroup
              calls={(group as ToolActivity[]).map(item => item.call)} executionById={executions} resultByCallId={results}>
              <WorkStep id={'group:' + first.call.id} icon={toolStepIcon(first.call.name)}
                title={t(first.call.name === 'file_read' ? 'chat.workProcess.readFiles' : first.call.name === 'file_list' ? 'chat.workProcess.listFolders' : 'chat.workProcess.searchFiles', { count: group.length })}>
                {group.map(item => <React.Fragment key={item.id}>{renderActivity(item)}</React.Fragment>)}
              </WorkStep>
            </ChatToolQuoteGroup>}
          </li>;
        })}</ol></WorkRail.Provider>
      </motion.div>}
      {trayItems.length > 0 && <motion.div key={tray.batch!.id} ref={tray.ref} className="work-process-tray"
        data-conversation-file-tray="true" onPointerEnter={tray.onPointerEnter} onPointerLeave={tray.onPointerLeave}
        initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}
        transition={transitionFor(motionLevel, TRAY_GLIDE)} style={{ overflow: 'hidden' }}>
        <FileChangeTrayContext.Provider value>{trayItems.map(item => <React.Fragment key={item.id}>{renderActivity(item)}</React.Fragment>)}</FileChangeTrayContext.Provider>
      </motion.div>}
    </AnimatePresence>
    {process.cards?.length && renderCards ? renderCards(process.cards) : null}
  </div>;
}
