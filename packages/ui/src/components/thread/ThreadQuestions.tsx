import React from 'react';
import type { OperationCancellationReceipt } from '@varin/protocol';
import { AnimatePresence, motion } from 'motion/react';
import { readUserQuestions, type Operation, type QuestionAnswer } from '@varin/protocol';
import { ThreadQuestion } from './ThreadQuestion';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { usePrefersReducedMotion } from '@/hooks/usePrefersReducedMotion';
import { useQuestionDraftStore } from '@/stores/useQuestionDraftStore';
import { WorkAction, WorkCard } from '@/components/conversation/WorkProcessParts';
import { revealWorkCard, workCardId } from '@/components/conversation/workProcessPresentation';
import { ChatToolQuote } from '@/components/conversation/ChatToolQuotes';
import { useOptionalConversationPresentation } from '@/components/conversation/ConversationContext';
import { operationInvocation } from '@/components/conversation/toolInvocation';

/** Layout-owned, nonmodal question dock. The composer remains a separate input. */
export function ThreadQuestions({ scopeKey, operations, enabled, onAnswer, onCancel, onRead, revealKey, revealOperationId }: {
  scopeKey: string;
  revealKey?: number;
  revealOperationId?: string;
  operations: Operation[];
  enabled(operation: Operation): boolean;
  onCancel(operation: Operation): Promise<OperationCancellationReceipt>;
  onRead(operation: Operation): Promise<Operation>;
  onAnswer(operation: Operation, answers: QuestionAnswer[]): Promise<Operation>;
}) {
  const { t } = useI18n(), reduced = usePrefersReducedMotion();
  const conversation = useOptionalConversationPresentation();
  const [hidden, setHidden] = React.useState(false);
  const [selected, setSelected] = React.useState<string>();
  const dock = React.useRef<HTMLElement>(null), reopen = React.useRef<HTMLButtonElement>(null);
  const returnFocus = React.useRef(false);
  React.useEffect(() => { if (revealKey) { setHidden(false); if (revealOperationId) setSelected(revealOperationId); } }, [revealKey, revealOperationId]);
  const questions = operations.filter(operation => operation.executor === 'ask_user' && operation.phase !== 'terminal');
  const current = questions.find(operation => operation.id === selected) ?? questions.find(enabled) ?? questions[0];
  React.useEffect(() => {
    if (!revealKey || hidden || !current || revealOperationId && current.id !== revealOperationId) return;
    revealWorkCard(workCardId(current.id));
  }, [current?.id, hidden, revealKey, revealOperationId]);
  React.useEffect(() => {
    for (const operation of operations) if (operation.executor === 'ask_user' && operation.phase === 'terminal') {
      useQuestionDraftStore.getState().release(JSON.stringify([scopeKey, operation.id]));
    }
  }, [operations, scopeKey]);
  const close = () => { returnFocus.current = Boolean(dock.current?.contains(document.activeElement)); setHidden(true); };
  const transition = { duration: reduced ? 0 : .2, ease: [.22, 1, .36, 1] as const };
  const invocation = current ? operationInvocation(current) : undefined;
  const execution = current && Object.values(conversation?.toolExecutions ?? {}).find(item => item.operationId === current.id);
  const card = current && <WorkCard id={workCardId(current.id)} icon="question" tone="warning" title={t('chat.questionCard.inputNeeded')}
    label={t('chat.questionCard.inputNeeded')} status={<WorkAction icon="arrow-down-s" label={t('chat.question.fold')} onClick={close} />}>
    {questions.length > 1 && <select className="thread-question-requests" aria-label={t('chat.question.requests')} value={current.id} onChange={event => setSelected(event.target.value)}>
      {questions.map((operation, index) => <option key={operation.id} value={operation.id}>{index + 1} / {questions.length} · {readUserQuestions((operation.intent as { call?: { arguments?: unknown } })?.call?.arguments)[0]?.question}</option>)}
    </select>}
    <ThreadQuestion key={current.id} scopeKey={scopeKey} operation={current} enabled={enabled(current)} onAnswer={answers => onAnswer(current, answers)}
      onCancel={() => onCancel(current)} onRead={() => onRead(current)} />
  </WorkCard>;
  return <div className="chat-input-column thread-questions" onKeyDown={event => {
    if (event.key === 'Escape' && !hidden) { event.preventDefault(); event.stopPropagation(); close(); }
  }}>
    <AnimatePresence initial={false} mode="wait">
      {current && (hidden ? <motion.button key="reopen" ref={reopen} type="button" className="thread-question-reopen" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={transition}
        onAnimationComplete={() => { if (returnFocus.current) { reopen.current?.focus({ preventScroll: true }); returnFocus.current = false; } }}
        onClick={() => setHidden(false)}><Icon name="question" className="size-4" /><span>{t('chat.questionCard.inputNeeded')}{questions.length > 1 && <> · {questions.length}</>}</span><Icon name="arrow-up-s" className="size-4" /></motion.button>
        : <motion.section key="questions" ref={dock} className="thread-question-surface"
          initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={transition}>
          {invocation && execution ? <ChatToolQuote link call={{ ...invocation.call, id: execution.toolCallId }}
            execution={execution} result={invocation.result} label={t('chat.context.quoteContent')}>{card}</ChatToolQuote> : card}
        </motion.section>)}
    </AnimatePresence>
  </div>;
}
