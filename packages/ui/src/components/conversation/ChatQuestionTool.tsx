import { WorkButton, WorkCard, WorkPanel, WorkStep } from './WorkProcessParts';
import { workCardId } from './workProcessPresentation';
import React from 'react';
import { readUserQuestions, userAnswerText, type QuestionAnswer } from '@varin/protocol';
import { useI18n } from '@/lib/i18n';
import { useOptionalConversationPresentation } from './ConversationContext';
import { ToolStatus } from './ToolDisclosure';
import { useToolOperation } from './useToolOperation';
import { toolRecord, toolText } from './toolInvocation';
import type { ToolViewProps } from './toolViewTypes';

export function ChatQuestionTool({ call, execution, result, status, generating, details }: ToolViewProps) {
  const { t } = useI18n(), conversation = useOptionalConversationPresentation();
  const args = toolRecord(call.arguments), data = toolRecord(result?.details ?? execution?.result);
  const id = call.name === 'question_status' ? toolText(args.operationId) : execution?.operationId || toolText(data.operationId);
  const reader = useToolOperation(id || undefined, call.name === 'ask_user' ? execution?.operation : undefined);
  const operation = reader.operation;
  const control = { ...(operation?.result?.kind === 'control' ? toolRecord(operation.result.value) : data), ...toolRecord(execution?.questionResponse) };
  const questions = readUserQuestions(call.name === 'ask_user' ? args : toolRecord(toolRecord(operation?.intent).call).arguments);
  const answers = Array.isArray(control.answers) ? control.answers as unknown as QuestionAnswer[] : [];
  const answered = typeof control.answer === 'string' || control.status === 'answered';
  const cancelled = operation?.outcome === 'cancelled' || control.cancelled === true || control.status === 'cancelled';
  const waiting = !answered && !cancelled && (operation?.phase === 'waiting' || status === 'waiting' || status === 'background');
  const opened = React.useRef(false);
  const [showAnswer, setShowAnswer] = React.useState(false);
  const answer = answered ? questions.map(q => userAnswerText(q, answers.find(value => value.questionId === q.id))).filter(Boolean).join(' · ') || toolText(control.answer) : '';
  const answerDetails = <div className="conversation-question-content">
    {questions.map(q => <div key={q.id}><p>{q.question}</p>
      {answered && <p className="text-muted-foreground">{userAnswerText(q, answers.find(value => value.questionId === q.id)) || (questions.length === 1 ? toolText(control.answer) : t('chat.question.skipped'))}</p>}
    </div>)}
    {answered && !questions.length && answer && <p>{answer}</p>}
    {reader.error && <p role="alert" className="text-destructive">{reader.error} <WorkButton onClick={() => void reader.refresh()}>{t('chat.tools.refresh')}</WorkButton></p>}
  </div>;
  if (call.name === 'ask_user' && waiting && id && conversation?.revealQuestion) return null;
  if (answered || cancelled) {
    const statusText = t(answered ? 'chat.question.answered' : 'chat.timeline.tools.cancelled');
    return <WorkCard id={workCardId(call.id)} icon={answered ? 'check' : 'close'}
      title={answered && answer ? t('chat.workProcess.answer', { answer }) : statusText}
      status={<WorkButton aria-expanded={showAnswer} onClick={() => {
        if (!showAnswer && !operation && reader.available) void reader.refresh();
        setShowAnswer(!showAnswer);
      }}>{t('chat.workProcess.failureDetails')}</WorkButton>}>
      {showAnswer && <div className="work-card-body"><WorkPanel raw={details}>{answerDetails}</WorkPanel></div>}
    </WorkCard>;
  }
  return <WorkCard id={workCardId(call.id)} icon="question" tone={waiting ? 'warning' : undefined}
    title={questions[0]?.question || t('chat.tools.question')}
    status={<ToolStatus status={status} generating={generating} />}
    actions={waiting && id && conversation?.revealQuestion ? <WorkButton onClick={() => conversation.revealQuestion?.(id)}>{t('chat.questionCard.inputNeeded')}</WorkButton> : undefined}>
    <WorkStep id={'question:' + call.id} icon="question" actions={false} raw={details}
      title={questions[0]?.question || t('chat.tools.question')} meta={questions.length > 1 ? questions.length : undefined}
      onExpanded={open => {
      if (open && !opened.current && !operation && reader.available) void reader.refresh();
      opened.current = open;
    }}>
      {answerDetails}
    </WorkStep>
  </WorkCard>;
}
