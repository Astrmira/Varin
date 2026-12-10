import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { AnimatePresence, motion } from 'motion/react';
import { CODEX_PERMISSION_PROFILE_OPTION, CODEX_SERVICE_TIER_OPTION, type ExternalAgentCapabilities } from '@varin/application-client';
import { useI18n } from '@/lib/i18n';
import { Icon } from '@/components/icon/Icon';
import { cn } from '@/lib/utils';
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { dropdownMenuPopupClass } from '@/components/ui/dropdown-menu.styles';
import { MenuHighlight } from '@/components/ui/MenuHighlight';
import { MobileOverlayPanel } from '@/components/ui/MobileOverlayPanel';
import { ModelLogo } from '@/components/ui/ModelLogo';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { SwapText } from '@/components/motion/SwapText';
import { usePrefersReducedMotion } from '@/hooks/usePrefersReducedMotion';
import { THINKING_LEVELS } from '@varin/protocol';
import { ThinkingSlider } from './ThinkingSlider';
import { externalGenericOptions, externalModelChoice, externalThinkingOptions, normalizeExternalSessionChoice, type ExternalSessionChoice } from './externalSessionChoice';
import './external-composer.css';

export interface ExternalComposerOptions {
  capabilities?: ExternalAgentCapabilities;
  loadError?: string;
  source?: 'live' | 'cached';
  choice: ExternalSessionChoice;
  disabled?: boolean;
  retryDisabled?: boolean;
  retryDisabledReason?: string;
  session?: { pending: boolean; error?: string; connect(): void };
  /** Only provided while an existing external turn is active. */
  delivery?: { mode: 'steer' | 'next_turn'; canSteer: boolean };
  onChange(choice: ExternalSessionChoice): void;
  onInteract?(kind: 'focus' | 'input' | 'menu'): void;
  onRetryModels?(): void;
}
export type ExternalSelectorKind = 'model' | 'thinking' | 'mode' | { config: string };

type SelectorValue = { id: string; name: string; description?: string };
type Translate = ReturnType<typeof useI18n>['t'];
function permissionLabel(value: string, name: string, t: Translate) {
  switch (value) {
    case ':read-only': return t('external.codex.permissions.readOnly');
    case ':workspace': return t('external.codex.permissions.workspace');
    case ':danger-full-access': return t('external.codex.permissions.full');
    default: return name;
  }
}
const isPermission = (kind: ExternalSelectorKind) => typeof kind === 'object' && kind.config === CODEX_PERMISSION_PROFILE_OPTION;

function selector(options: ExternalComposerOptions, kind: ExternalSelectorKind, t: Translate): { current?: string; selected?: string; values: SelectorValue[] } {
  const { capabilities: caps, choice } = options;
  if (typeof kind === 'object') {
    const config = externalGenericOptions(choice, caps).find(option => option.id === kind.config);
    return { current: config?.currentValue === undefined ? undefined : String(config.currentValue), selected: choice.config?.[kind.config], values: config?.type === 'boolean'
      ? [{ id: 'true', name: 'true' }, { id: 'false', name: 'false' }] : config?.options.map(value => ({
        id: value.value, name: isPermission(kind) ? permissionLabel(value.value, value.name, t) : value.name,
        ...(value.description ? { description: value.description } : {}),
      })) ?? [] };
  }
  const { levels, sessionOption, modelChanged } = externalThinkingOptions(choice, caps);
  const currentThinking = caps?.current?.thinking ?? (typeof sessionOption?.currentValue === 'string' ? sessionOption.currentValue : undefined);
  return { current: kind === 'thinking' ? modelChanged ? undefined : currentThinking : caps?.current?.[kind], selected: choice[kind], values: kind === 'model' ? caps?.models ?? [] : kind === 'mode' ? caps?.modes ?? []
    : levels?.map(level => ({ id: level, name: sessionOption?.options.find(option => option.value === level)?.name ?? level })) ?? [] };
}
function choose(options: ExternalComposerOptions, kind: ExternalSelectorKind, value?: string) {
  const { choice, capabilities, onChange } = options;
  if (typeof kind === 'object') {
    const config = { ...choice.config };
    if (value === undefined) delete config[kind.config]; else config[kind.config] = value;
    onChange({ ...choice, config });
  } else if (kind === 'thinking') {
    const { sessionOption } = externalThinkingOptions(choice, capabilities);
    const config = { ...choice.config };
    if (sessionOption) delete config[sessionOption.id];
    onChange({ ...choice, thinking: value, config });
  } else onChange(kind === 'model' ? externalModelChoice(choice, value ?? '', capabilities) : { ...choice, [kind]: value });
}

type IconName = React.ComponentProps<typeof Icon>['name'];
type ConfigOption = NonNullable<ExternalAgentCapabilities['configOptions']>[number];
type ChoiceRow = { id: string; name: string; provider?: string };

function thinkingStops(options: ExternalComposerOptions, t: Translate) {
  const { selectedModel } = externalThinkingOptions(options.choice, options.capabilities);
  const labels = options.capabilities?.models.find(model => model.id === selectedModel)?.thinkingLabels;
  return selector(options, 'thinking', t).values.map(item => {
    const known = THINKING_LEVELS.find(level => level === item.id);
    return { id: item.id, name: known ? t(`settings.agents.thinking.${known}`) : labels?.[item.id] ?? item.name };
  });
}

function thinkingName(level: string | undefined, stops: SelectorValue[], t: Translate) {
  if (!level) return undefined;
  const known = THINKING_LEVELS.find(item => item === level);
  return stops.find(stop => stop.id === level)?.name ?? (known ? t(`settings.agents.thinking.${known}`) : level);
}

function ThinkingSection({ options, onComplete }: { options: ExternalComposerOptions; onComplete?(): void }) {
  const { t } = useI18n();
  const stops = thinkingStops(options, t);
  const { selected, current } = selector(options, 'thinking', t);
  if (stops.length < 2) {
    const name = thinkingName(selected ?? current, stops, t) ?? stops[0]?.name;
    return name ? <p className="external-composer-section-label">{t('external.composerThinking')} · {name}</p> : null;
  }
  return <div className="external-composer-thinking">
    <ThinkingSlider key={JSON.stringify(stops.map(stop => stop.id))} label={t('external.composerThinking')}
      stops={stops} value={selected || current} disabled={options.disabled}
      onSelect={value => { choose(options, 'thinking', value); onComplete?.(); }} />
  </div>;
}

function ChoiceRows({ rows, value, label, search, disabled, models, onSelect }: {
  rows: ChoiceRow[]; value?: string | undefined; label: string; search?: React.RefObject<HTMLInputElement | null>;
  disabled?: boolean | undefined; models?: boolean; onSelect(id: string): void;
}) {
  const root = React.useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = React.useState<string>();
  const checked = rows.findIndex(row => row.id === value);
  const groups = new Map<string | undefined, ChoiceRow[]>();
  for (const row of rows) {
    const list = groups.get(row.provider);
    if (list) list.push(row);
    else groups.set(row.provider, [row]);
  }
  const focusRow = (current: HTMLElement, key: string) => {
    const buttons = [...(root.current?.querySelectorAll<HTMLElement>('button[role="menuitemradio"]') ?? [])];
    const index = buttons.indexOf(current);
    const next = key === 'Home' ? 0 : key === 'End' ? buttons.length - 1 : index + (key === 'ArrowDown' ? 1 : -1);
    if (next < 0 && search?.current) search.current.focus();
    else {
      const button = buttons[Math.max(0, Math.min(buttons.length - 1, next))];
      button?.focus({ preventScroll: true }); button?.scrollIntoView?.({ block: 'nearest' });
    }
  };
  return <div ref={root} role="group" aria-label={label} className="external-composer-rows" onPointerLeave={() => setHighlight(undefined)}>
    <MenuHighlight />
    {[...groups].map(([provider, list]) => <React.Fragment key={provider ?? ''}>
      {provider && <p className="external-composer-provider">{provider}</p>}
      {list.map(row => <button key={row.id} type="button" role="menuitemradio" disabled={disabled}
        aria-checked={row.id === value} data-checked={row.id === value ? '' : undefined}
        data-highlighted={highlight === row.id ? '' : undefined}
        tabIndex={row.id === value || checked < 0 && row === rows[0] ? 0 : -1}
        className="external-composer-row" onPointerEnter={() => setHighlight(row.id)} onFocus={() => setHighlight(row.id)} onBlur={() => setHighlight(undefined)}
        onKeyDown={event => { if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) { event.preventDefault(); focusRow(event.currentTarget, event.key); } }}
        onClick={() => onSelect(row.id)}>
        {models && <ModelLogo modelId={row.id} displayName={row.name} className="size-4 shrink-0" />}
        <span className="min-w-0 flex-1">{row.name}</span>
        <span className="inline-grid size-3.5 shrink-0 place-items-center text-primary" aria-hidden="true">{row.id === value && <Icon name="check" className="size-3" />}</span>
      </button>)}
    </React.Fragment>)}
  </div>;
}

function ModelSection({ options, onComplete }: { options: ExternalComposerOptions; onComplete?(): void }) {
  const { t } = useI18n();
  const { capabilities } = options;
  const error = options.loadError ?? capabilities?.modelsError;
  const [query, setQuery] = React.useState('');
  const search = React.useRef<HTMLInputElement>(null);
  const rows = capabilities?.models ?? [];
  const visible = rows.filter(row => [row.name, row.id, row.provider].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const label = t('external.model');
  const chooseModel = (id: string) => { choose(options, 'model', id); onComplete?.(); };
  if (!rows.length && capabilities && !error && !options.choice.model) return null;
  return <section className="external-composer-section" aria-label={label}>
    <p className="external-composer-section-label">{label}</p>
    {rows.length > 8 && <label className="external-composer-search">
      <Icon name="search" className="size-3.5 shrink-0 text-muted-foreground" />
      <input ref={search} type="search" value={query} onChange={event => setQuery(event.target.value)}
        aria-label={t('external.searchModels')} placeholder={t('external.composerSearch', { count: rows.length })}
        onKeyDown={event => {
          if (event.key === 'Enter' && visible[0]) { event.preventDefault(); chooseModel(visible[0].id); }
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            search.current?.closest('section')?.querySelector<HTMLElement>('button[role="menuitemradio"]')?.focus();
          }
        }} />
    </label>}
    {error && <div role="alert" className="space-y-1 px-2 py-1 text-destructive">
      <p>{options.loadError ?? `${t('external.modelsError')}: ${error}`}</p>
      {options.onRetryModels && <button type="button" disabled={options.disabled || options.retryDisabled || Boolean(options.retryDisabledReason)}
        className="rounded border px-2 py-1 text-foreground" onClick={options.onRetryModels}>{t(options.session || capabilities?.modelsRefresh ? 'external.retryModels' : 'external.reconnect')}</button>}
      {options.retryDisabledReason && <p className="text-muted-foreground">{options.retryDisabledReason}</p>}
    </div>}
    {!capabilities && !error && !options.session && <p className="external-composer-section-label">{t('external.capabilitiesPending')}</p>}
    <div className={cn(rows.length > 8 && 'external-composer-model-list')}>
      <ChoiceRows rows={visible} value={options.choice.model || capabilities?.current?.model} label={label} search={search}
        disabled={options.disabled} models onSelect={chooseModel} />
      {query && !visible.length && <p className="external-composer-section-label">{t('external.composerNoModels')}</p>}
    </div>
  </section>;
}

function configValue(options: ExternalComposerOptions, config: ConfigOption) {
  return options.choice.config?.[config.id] ?? (config.currentValue === undefined ? undefined : String(config.currentValue));
}

const isPermissionConfig = (config: ConfigOption) => config.purpose === 'permission';

function ModeControls({ options, compact, permission }: { options: ExternalComposerOptions; compact?: boolean | undefined; permission: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = React.useState(false);
  const legacy = Boolean(options.capabilities?.modes?.length)
    && (options.capabilities?.modeKind === 'permission') === permission;
  const sections = [
    ...(legacy ? [{ kind: 'mode' as const, label: permission ? t('external.codex.permissions') : t('external.mode') }] : []),
    ...externalGenericOptions(options.choice, options.capabilities)
      .filter(item => permission ? isPermissionConfig(item) : item.category === 'mode')
      .map(item => ({ kind: { config: item.id }, label: item.id === CODEX_PERMISSION_PROFILE_OPTION ? t('external.codex.permissions') : item.name })),
  ].map(section => {
    const { current, selected, values } = selector(options, section.kind, t);
    return { ...section, value: selected ?? current, values };
  });
  if (!sections.length) return null;
  const label = permission ? t('external.composerPermission') : t('external.mode');
  const icon = permission ? 'shield-check' : 'list-check-2';
  const names = sections.map(section => section.values.find(value => value.id === section.value)?.name ?? section.value).filter(Boolean);
  const name = names.join(' · ') || (options.source === 'cached' ? label : t('external.notReported'));
  const tint = !permission && sections.some(({ value, values }) => value && value !== (values.find(item => item.id === 'default') ?? values[0])?.id);
  const changeOpen = (next: boolean) => { setOpen(next); if (next) options.onInteract?.('menu'); };
  const chooseMode = (kind: ExternalSelectorKind, id: string) => { choose(options, kind, id); setOpen(false); };
  const trigger = <><Icon name={icon} className={cn(compact ? 'size-4' : 'size-3.5', 'shrink-0')} />
    {!compact && <span className="max-w-36 truncate"><SwapText text={name} hold={0} resize /></span>}</>;
  const missing = sections.some(section => section.value && !section.values.some(value => value.id === section.value));
  const unavailable = missing ? <p role="status" className="px-2 py-1 typography-meta text-muted-foreground">{t('external.codex.permissions.unavailable')}</p> : null;
  if (compact) return <>
    <button type="button" className={cn('composer-icon-trigger', tint ? 'composer-icon-tint text-primary' : 'text-muted-foreground')}
      aria-label={label} title={name} disabled={options.disabled} onClick={() => changeOpen(true)}>{trigger}</button>
    <MobileOverlayPanel open={open} title={label} onClose={() => setOpen(false)}>
      {sections.map(({ kind, label: title, value, values }) => <section key={JSON.stringify(kind)}>
        {sections.length > 1 && <p className="external-composer-section-label">{title}</p>}
        <ChoiceRows rows={values} value={value} label={title} onSelect={id => chooseMode(kind, id)} />
      </section>)}
      {unavailable}
    </MobileOverlayPanel>
  </>;
  return <DropdownMenu open={open} onOpenChange={changeOpen}>
    <DropdownMenuTrigger asChild><button type="button" className={cn('external-composer-chip text-muted-foreground', tint && 'composer-icon-tint text-primary')}
      aria-label={label} title={name} disabled={options.disabled}>{trigger}</button></DropdownMenuTrigger>
    <DropdownMenuContent side="top" align="start" sideOffset={7} portalToBody className="min-w-48">
      {sections.map(({ kind, label: title, value, values }) => <React.Fragment key={JSON.stringify(kind)}>
        <DropdownMenuLabel>{sections.length > 1 ? title : label}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={value ?? ''} onValueChange={id => chooseMode(kind, String(id))}>
          {values.map(value => <DropdownMenuRadioItem key={value.id} value={value.id}>{value.name}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </React.Fragment>)}
      {unavailable}
    </DropdownMenuContent>
  </DropdownMenu>;
}

function parameterLabel(config: ConfigOption, t: Translate) {
  if (config.id !== CODEX_SERVICE_TIER_OPTION) return config.name;
  return t(config.type === 'boolean' ? 'external.codex.serviceTier.fast' : 'external.codex.serviceTier');
}

function serviceTierLabel(option: { value: string; name: string }, t: Translate) {
  switch (option.value) {
    case 'default': return t('external.codex.serviceTier.standard');
    case 'priority':
    case 'fast': return t('external.codex.serviceTier.fast');
    case 'ultrafast': return t('external.codex.serviceTier.ultrafast');
    default: return option.name;
  }
}

function Parameter({ options, config }: { options: ExternalComposerOptions; config: ConfigOption }) {
  const { t } = useI18n();
  const value = configValue(options, config);
  const set = (id: string) => choose(options, { config: config.id }, id);
  const name = parameterLabel(config, t);
  const label = <span className="min-w-0 flex-1">{name}</span>;
  if (config.type === 'boolean') return <label className="external-composer-param">
    <Icon name={parameterIcon(config)} className="size-3.5 shrink-0 text-muted-foreground" />{label}
    <Switch checked={value === 'true'} disabled={options.disabled} aria-label={name} onCheckedChange={checked => set(String(checked))} />
  </label>;
  const selected = config.options.findIndex(option => option.value === value);
  const optionLabel = (option: (typeof config.options)[number]) =>
    config.id === CODEX_SERVICE_TIER_OPTION ? serviceTierLabel(option, t) : option.name;
  return <div className="external-composer-param">{label}
    {config.options.length <= 4
      ? <div role="group" aria-label={name} className="external-composer-segments"
          style={{ '--segment-count': config.options.length, '--segment-index': selected } as React.CSSProperties}>
          {selected >= 0 && <span aria-hidden="true" />}
          {config.options.map(option => <button key={option.value} type="button" aria-pressed={option.value === value}
            disabled={options.disabled} onClick={() => set(option.value)}>{optionLabel(option)}</button>)}
        </div>
      : <select aria-label={name} className="max-w-[65%] rounded border border-border bg-background px-2 py-1"
          value={value ?? ''} disabled={options.disabled} onChange={event => set(event.target.value)}>
          {selected < 0 && <option value="" disabled />}
          {config.options.map(option => <option key={option.value} value={option.value}>{optionLabel(option)}</option>)}
        </select>}
  </div>;
}

function parameterIcon(config: ConfigOption): IconName {
  return /^(?:ultra|ultracode)$/.test(config.id) ? 'sparkling' : 'flashlight';
}

function ModelPanel({ options }: { options: ExternalComposerOptions }) {
  const { t } = useI18n();
  const configurations = externalGenericOptions(options.choice, options.capabilities)
    .filter(config => !isPermissionConfig(config) && config.category !== 'mode');
  const parameters = configurations.filter(config => config.category === 'model_config');
  const other = configurations.filter(config => config.category !== 'model_config' && !['model', 'thought_level'].includes(config.category ?? ''));
  const dirty = Boolean(options.choice.model || options.choice.thinking || options.choice.mode || Object.keys(options.choice.config ?? {}).length);
  return <>
    <div className="external-composer-panel-head">
      <span>{t('external.composerNextTurn')}</span>
      <button type="button" aria-hidden={!dirty} tabIndex={dirty ? 0 : -1} disabled={!dirty || options.disabled}
        data-visible={dirty || undefined} onClick={() => options.onChange({})}>{t('external.composerRestore')}</button>
    </div>
    <ModelSection options={options} />
    {options.session && <section className="external-composer-section flex flex-wrap items-center justify-between gap-1 px-2">
      {options.session.error && <p role="alert" className="w-full typography-meta text-destructive">{options.session.error}</p>}
      <Button type="button" size="sm" variant="outline" disabled={options.disabled || options.session.pending} onClick={options.session.connect}>
        {options.session.pending && <Icon name="loader-4" className="size-3.5 motion-safe:animate-spin" />}
        {t(options.session.pending ? 'external.connecting' : options.session.error ? 'external.reconnect' : 'external.connectOriginal')}
      </Button>
    </section>}
    <ThinkingSection options={options} />
    {[{ title: t('external.composerModelParameters'), rows: parameters }, { title: t('external.composerOther'), rows: other }].map(({ title, rows }) =>
      rows.length > 0 && <section key={title} className="external-composer-section" aria-label={title}>
        <p className="external-composer-section-label">{title}</p>
        {rows.map(config => <Parameter key={config.id} config={config} options={options} />)}
      </section>)}
  </>;
}

export function ExternalModelControls({ options, compact }: { options: ExternalComposerOptions; compact?: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = React.useState(false);
  const reduced = usePrefersReducedMotion();
  const { selected, current, values } = selector(options, 'model', t);
  const value = selected || current;
  const modelName = values.find(row => row.id === value)?.name ?? value ?? t('external.model');
  const stops = thinkingStops(options, t);
  const thinking = selector(options, 'thinking', t);
  const effort = thinkingName(thinking.selected ?? thinking.current, stops, t);
  const flags = externalGenericOptions(options.choice, options.capabilities).filter(config =>
    config.category === 'model_config' && config.type === 'boolean' && configValue(options, config) === 'true');
  const label = t('external.composerModelAndThinking');
  const changeOpen = (next: boolean) => { setOpen(next); if (next) options.onInteract?.('menu'); };
  const trigger = <>
    <ModelLogo modelId={value} displayName={modelName} className="size-3.5 shrink-0" />
    <span className="external-composer-model-name"><SwapText text={modelName} hold={0} resize /></span>
    {!compact && effort && <span className="flex shrink-0 text-muted-foreground">·&nbsp;<SwapText text={effort} hold={0} resize /></span>}
    <AnimatePresence initial={false}>{flags.map(flag => <motion.span className="inline-grid shrink-0 place-items-center overflow-hidden" key={flag.id} title={parameterLabel(flag, t)}
      initial={reduced ? false : { opacity: 0, scale: .5, width: 0 }} animate={{ opacity: 1, scale: 1, width: 12 }}
      exit={reduced ? undefined : { opacity: 0, scale: .5, width: 0 }} transition={{ type: 'spring', duration: .32, bounce: .25 }}>
      <Icon name={parameterIcon(flag)} className="size-3 text-muted-foreground" />
    </motion.span>)}</AnimatePresence>
    <Icon name="arrow-down-s" className="external-composer-caret size-3 shrink-0 text-muted-foreground" />
  </>;
  if (compact) return <>
    <button type="button" className="external-composer-chip" title={modelName} aria-label={label} aria-expanded={open} disabled={options.disabled} onClick={() => changeOpen(true)}>{trigger}</button>
    <MobileOverlayPanel open={open} title={label} contentMaxHeightClassName="max-h-[min(72vh,560px)]" onClose={() => setOpen(false)}>
      <ModelPanel options={options} />
    </MobileOverlayPanel>
  </>;
  return <Popover.Root open={open} onOpenChange={changeOpen}>
    <Popover.Trigger className="external-composer-chip" title={modelName} aria-label={label} disabled={options.disabled}>{trigger}</Popover.Trigger>
    <Popover.Portal><Popover.Positioner side="top" align="end" sideOffset={7} collisionPadding={8} className="z-50">
      <Popover.Popup aria-label={label} className={cn(dropdownMenuPopupClass, 'external-composer-panel')}
        initialFocus={method => method === 'keyboard'}><ModelPanel options={options} /></Popover.Popup>
    </Popover.Positioner></Popover.Portal>
  </Popover.Root>;
}

export function ExternalModeControls({ options, compact }: { options: ExternalComposerOptions; compact?: boolean }) {
  return <><ModeControls options={options} compact={compact} permission={false} /><ModeControls options={options} compact={compact} permission /></>;
}

/** Slash commands use the same choices as the toolbar. */
export function ExternalOptionMenu({ options, kind, onComplete }: { options: ExternalComposerOptions; kind: ExternalSelectorKind; onComplete?(): void }) {
  const { t } = useI18n();
  if (kind === 'model') return <ModelSection options={options} onComplete={onComplete} />;
  if (kind === 'thinking') return <ThinkingSection options={options} onComplete={onComplete} />;
  const { values, selected, current } = selector(options, kind, t);
  return <ChoiceRows rows={values} value={selected ?? current} label={t('external.mode')} disabled={options.disabled}
    onSelect={id => { choose(options, kind, id); onComplete?.(); }} />;
}
/** Cached selections are editable. Only a live directory may invalidate an override. */
export function ExternalChoiceValidation({ options }: { options: ExternalComposerOptions }) {
  const { t } = useI18n();
  const [cleared, setCleared] = React.useState(false);
  React.useEffect(() => {
    if (!options.capabilities || options.source !== 'live') return;
    const normalized = normalizeExternalSessionChoice(options.choice, options.capabilities);
    if (JSON.stringify(normalized) === JSON.stringify(options.choice)) return;
    options.onChange(normalized); setCleared(true);
  }, [options]);
  const permission = options.choice.config?.[CODEX_PERMISSION_PROFILE_OPTION];
  const unavailable = permission !== undefined && options.capabilities && !options.capabilities.configOptions?.some(config =>
    isPermissionConfig(config) && config.id === CODEX_PERMISSION_PROFILE_OPTION && config.options.some(choice => choice.value === permission));
  const message = unavailable ? t('external.codex.permissions.unavailable') : cleared ? t('external.invalidChoice') : undefined;
  return message ? <p role="status" className="px-3 py-1 typography-meta text-muted-foreground">{message}</p> : null;
}
