import type { I18nKey, useI18n } from '@/lib/i18n';
import type { IconName } from '@/components/icon/icons';

export const workToolLabels: Record<string, I18nKey> = {
  todo: 'chat.tools.plan', memory: 'chat.tools.memory', goal_report: 'chat.tools.goal', follow_up: 'chat.tools.followup',
  retrieval_control: 'chat.explore.status',
  settings_read: 'chat.tools.settings', settings_search: 'chat.tools.settings', settings_update: 'chat.tools.settings', settings_action: 'chat.tools.settings',
  threads: 'chat.tools.readThreads', read_thread: 'chat.tools.readThreads', child_status: 'chat.tools.childStatus',
  child_report: 'chat.tools.childReport', wait_child: 'chat.tools.childWait', child_cancel: 'chat.tools.childCancel',
  agent_rename: 'chat.tools.rename', submit_code: 'chat.tools.submitCode', update: 'chat.tools.updateCode',
  ask_user: 'chat.tools.question', question_status: 'chat.tools.question', tool_describe: 'chat.tools.capabilities', resource_read: 'chat.tools.resource',
};

const states: Record<string, I18nKey> = {
  available: 'chat.tools.state.ready', ok: 'chat.timeline.tools.success', success: 'chat.timeline.tools.success',
  error: 'chat.timeline.tools.error', unfinished: 'chat.timeline.tools.running', waiting: 'chat.timeline.tools.waiting',
  background: 'chat.timeline.tools.background', denied: 'chat.permission.denied', allowed: 'chat.permission.allowed',
  enabled: 'chat.tools.state.ready', disabled: 'settings.varin.externalAccess.phase.disabled', auto: 'chat.tools.state.ready',
  opening: 'chat.tools.state.opening', live: 'chat.tools.state.live', stopping: 'chat.tools.state.stopping', stopped: 'chat.tools.state.stopped',
  stop_requested: 'chat.tools.cancelAwaitingStop',
  not_created: 'chat.tools.state.direct', absent: 'chat.tools.state.missing', resolved: 'chat.tools.state.ready',
  installed_disabled: 'chat.tools.state.installedDisabled', candidate_staged: 'chat.tools.state.candidateStaged',
  application_requested: 'chat.tools.state.applicationRequested', selected: 'chat.tools.state.selected',
  working: 'chat.timeline.tools.running', input_required: 'chat.timeline.tools.waiting', active: 'chat.tools.state.active',
  paused: 'chat.tools.state.paused', closed: 'chat.tools.state.stopped', installed: 'chat.tools.state.ready',
  observed: 'chat.tools.conditionMet', held: 'chat.timeline.tools.waiting', admitted: 'chat.timeline.tools.background',
  control_paused: 'chat.tools.state.paused', manual_pause: 'chat.tools.state.paused',
  ready: 'chat.tools.state.ready', applied: 'chat.tools.state.applied', partial: 'chat.tools.state.partial',
  failed: 'chat.timeline.tools.error', cancelled: 'chat.timeline.tools.cancelled', unknown: 'chat.timeline.tools.unknown',
  pending: 'chat.tools.state.pending', in_progress: 'chat.timeline.tools.running', running: 'chat.timeline.tools.running',
  starting: 'harness.threads.state.starting', completed: 'chat.timeline.tools.success', succeeded: 'chat.timeline.tools.success',
  preparing: 'chat.explore.phase.preparing', settling: 'chat.explore.phase.finishing',
  exited: 'chat.tools.state.exited', released: 'chat.tools.state.released', blocked: 'chat.tools.state.blocked',
  unavailable: 'chat.tools.state.unavailable', missing: 'chat.tools.state.missing', stale: 'chat.tools.state.stale',
  global: 'chat.tools.scope.global', project: 'chat.tools.scope.project', thread: 'chat.tools.scope.thread', currentThread: 'chat.tools.scope.thread',
  immediate: 'chat.tools.effect.immediate', 'next-run': 'chat.tools.effect.nextRun', restart: 'chat.tools.effect.restart', manual: 'chat.tools.effect.manual',
  'next-request': 'chat.tools.effect.nextRequest',
};
export const toolValueLabel = (value: unknown, t: ReturnType<typeof useI18n>['t']): string =>
  typeof value === 'string' ? states[value] ? t(states[value]) : value : '';

const fileTools: Record<string, I18nKey> = {
  file_read: 'chat.tools.readFile', file_list: 'chat.dialogue.list', file_search: 'chat.dialogue.search',
  file_write: 'chat.dialogue.write', file_edit: 'chat.dialogue.edit', apply_patch: 'chat.dialogue.edit',
  file_restore: 'chat.tools.restoreFiles', recovery_points: 'chat.tools.recoveryPoints', deliver_file: 'chat.workProcess.deliver',
};
const processTools: Record<string, I18nKey> = {
  process_spawn: 'chat.toolSummary.runProcess', process_read: 'chat.tools.processOutput', process_write: 'chat.tools.processInput',
  process_inspect: 'chat.tools.inspectProcess', process_resize: 'chat.tools.resizeTerminal', process_stop: 'chat.tools.stopProcess', wait_process: 'chat.tools.waitProcess',
};
const labels: Record<string, I18nKey> = {
  ...fileTools, ...processTools, ...workToolLabels,
  dispatch: 'chat.workProcess.dispatch', send: 'chat.workProcess.send', work_locations: 'chat.workProcess.locations', executors: 'chat.workProcess.executors',
  work_location_bind: 'chat.toolAction.open', work_location_switch: 'chat.toolAction.navigate', work_location_transfer: 'chat.toolAction.write',
  external_sessions: 'chat.tools.readThreads', tool_invoke: 'chat.workProcess.tool',
  scripts: 'chat.tools.capabilities', script_open: 'chat.dialogue.scriptOpen', script_run: 'chat.dialogue.script', script_close: 'chat.dialogue.scriptClose',
  websearch: 'chat.tools.searchSources', research_search: 'chat.tools.searchSources', research_decide: 'chat.dialogue.plan',
  webfetch: 'chat.tools.readSource', document_read: 'chat.dialogue.document', code_retrieval: 'chat.explore.title',
  browser_open: 'chat.toolAction.open', browser_act: 'chat.toolAction.navigate', browser_read: 'chat.dialogue.webRead',
  browser_resources: 'chat.toolAction.list', browser_tabs: 'chat.toolAction.list', browser_files: 'chat.toolAction.save',
  computer_observe: 'chat.tools.observeComputer', computer_query: 'chat.tools.queryComputer', computer_await: 'chat.tools.awaitComputer',
  office_read: 'chat.dialogue.document', office_render: 'office.reader.preview', office_write: 'chat.dialogue.edit', office_export: 'chat.toolAction.export',
  image_edit: 'chat.tools.editImage', image_generate: 'chat.tools.generateImage', render_ui: 'chat.dialogue.render',
  runtime_contract: 'chat.tools.runtimeContract', extension_package: 'chat.tools.extensionPackage', materials: 'chat.tools.materials',
};

export function toolStepName(name: string, t: ReturnType<typeof useI18n>['t']): string {
  if (labels[name]) return t(labels[name]);
  if (name.startsWith('mcp__')) return name.slice(5).split('__').join(' · ');
  if (name.startsWith('mcp_')) return t('chat.tools.discoverService');
  if (name.startsWith('computer_')) return t('chat.tools.computer');
  if (name.startsWith('environment_forward')) return t('chat.tools.serviceForward');
  if (name.startsWith('language_')) return t('chat.workProcess.inspectCode');
  if (name.includes('.')) return name.split('.').map(part => part.replaceAll('_', ' ')).join(' · ');
  return t('chat.workProcess.tool');
}

export function toolStepIcon(name: string): IconName {
  if (name === 'tool_describe') return 'tools';
  if (name === 'work_locations' || name === 'file_list') return 'folder-open';
  if (name === 'executors' || processTools[name]) return 'terminal';
  if (name === 'file_read') return 'file-text';
  if (['file_search', 'code_retrieval', 'websearch', 'research_search'].includes(name)) return 'search';
  if (fileTools[name] || name.startsWith('office_')) return 'file-code';
  if (name.startsWith('browser_') || ['webfetch', 'document_read'].includes(name)) return 'global';
  if (name.startsWith('computer_')) return 'computer';
  if (name.startsWith('script_') || name.startsWith('language_')) return 'code-sslash';
  if (name.startsWith('mcp_')) return 'plug';
  if (name.startsWith('image_')) return 'file-image';
  switch (name) {
    case 'todo': return 'list-check-2';
    case 'memory': return 'brain';
    case 'dispatch': return 'ai-agent';
    case 'send': return 'chat-3';
    case 'follow_up': return 'calendar-schedule';
    case 'ask_user': return 'question';
    case 'render_ui': return 'layout-grid';
    default: return 'tools';
  }
}
