import React from "react";
import { getRuntimeEndpointGeneration, type BotConversationMemorySettings } from "@varin/application-client";
import { useI18n } from "@/lib/i18n";
import { Switch } from "@/components/ui/switch";
import { readBotConversationMemory, updateBotConversationMemory } from "@/lib/bots";

export const DEFAULT_BOT_MEMORY_SETTINGS: BotConversationMemorySettings = { recallShared: true, writeShared: true };

export function BotMemorySettingsFields({ value, disabled, onChange }: {
  value: BotConversationMemorySettings;
  disabled?: boolean;
  onChange(next: BotConversationMemorySettings): void;
}) {
  const { t } = useI18n();
  return <div className="flex flex-col gap-2 text-sm">
    {(["recallShared", "writeShared"] as const).map(key => <div key={key} className="flex min-h-9 items-center justify-between gap-3">
      <span>{t(`bot.memory.settings.${key}`)}</span>
      <Switch aria-label={t(`bot.memory.settings.${key}`)} checked={value[key]} disabled={disabled}
        onCheckedChange={checked => onChange({ ...value, [key]: checked })} />
    </div>)}
  </div>;
}

export function BotMemorySettings({ botId, threadId }: { botId: string; threadId: string }) {
  const { t } = useI18n();
  const [value, setValue] = React.useState<BotConversationMemorySettings>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const lifetime = React.useRef<AbortController | null>(null);
  React.useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    setValue(undefined);
    setError("");
    setBusy(false);
    void readBotConversationMemory(botId, threadId, controller.signal).then(next => {
      if (!controller.signal.aborted) setValue(next);
    }, failure => { if (!controller.signal.aborted) setError(String(failure)); });
    return () => controller.abort();
  }, [botId, threadId]);
  const change = async (next: BotConversationMemorySettings) => {
    const controller = lifetime.current;
    const generation = getRuntimeEndpointGeneration();
    const active = () => !controller?.signal.aborted && generation === getRuntimeEndpointGeneration();
    setBusy(true);
    setError("");
    try {
      const saved = await updateBotConversationMemory(botId, threadId, next);
      if (active()) setValue(saved);
    } catch (failure) {
      if (active()) setError(String(failure));
    } finally {
      if (active()) setBusy(false);
    }
  };
  return <div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {value ? <BotMemorySettingsFields value={value} disabled={busy} onChange={next => { void change(next); }} />
      : !error && <p role="status" className="text-sm text-muted-foreground">{t("common.loading")}</p>}
  </div>;
}
