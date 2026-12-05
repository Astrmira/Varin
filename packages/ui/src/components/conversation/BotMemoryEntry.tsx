import React from "react";
import { getRuntimeEndpointGeneration, type BotMemoryForgetPreview, type BotMemoryItem, type BotMemoryParagraph } from "@varin/application-client";
import { getCurrentIntlLocale, useI18n } from "@/lib/i18n";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { ForgetMessageSelection } from "@/workbenches/bot/MemoryOrganizationReport";

export interface BotMemoryEntryActions {
  history(signal: AbortSignal): Promise<BotMemoryItem[]>;
  preview(): Promise<BotMemoryForgetPreview | undefined>;
  update(action: "correct" | "archive" | "forget", content?: string, selected?: string[]): Promise<void>;
  restore(previous: BotMemoryItem): Promise<void>;
  resolve(action: "accept" | "keep"): Promise<void>;
  clearHistory?(id: number): Promise<void>;
}

export function BotMemoryEntry({ item, actions, open, toggle, changed, openParagraph, source, label }: {
  item: BotMemoryItem;
  actions: BotMemoryEntryActions;
  open: boolean;
  toggle(): void;
  changed(action?: "forget"): void;
  openParagraph(pointer: BotMemoryParagraph): void;
  source?: React.ReactNode;
  label?: string;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = React.useState<string>();
  const [history, setHistory] = React.useState<BotMemoryItem[]>();
  const [forget, setForget] = React.useState<{ preview?: BotMemoryForgetPreview; selected: string[] }>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const format = new Intl.DateTimeFormat(getCurrentIntlLocale(), { dateStyle: "medium" });
  const historyRead = actions.history;
  React.useEffect(() => {
    if (!open) { setDraft(undefined); setForget(undefined); setError(""); return; }
    const controller = new AbortController();
    const endpoint = getRuntimeEndpointGeneration();
    const current = () => !controller.signal.aborted && endpoint === getRuntimeEndpointGeneration();
    void historyRead(controller.signal).then(rows => { if (current()) setHistory(rows); },
      error => { if (current()) setError(String(error)); });
    return () => controller.abort();
  }, [open, historyRead]);
  const act = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try { await operation(); } catch (failure) { setError(String(failure)); }
    finally { setBusy(false); }
  };
  const mutate = (operation: () => Promise<void>, result?: "forget") => { void act(async () => { await operation(); changed(result); }); };
  const updatedAt = item.revisedAt ?? item.formedAt ?? item.createdAt;
  const conflict = item.conflict;
  return <>
    <button type="button" className="flex w-full flex-col gap-1.5 text-left" aria-expanded={open} onClick={toggle}>
      <span className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed">{item.content}</span>
      <span className="bot-memory-meta flex flex-wrap gap-1.5">
        <time dateTime={new Date(updatedAt).toISOString()}>{format.format(updatedAt)}</time>
        {item.origin === "user" ? <span>{t("bot.memory.userEdited")}</span> : label && <span>{label}</span>}
        {item.inactive && <span>{t("bot.memory.archived")}</span>}
        {conflict && !item.inactive && <span className="bot-tag">{t("bot.memory.organization.conflict")}</span>}
      </span>
    </button>
    <div className="bot-fold" data-open={open} inert={!open}>
      <div>
        <div className="flex flex-col gap-2.5 pt-2.5 text-sm">
          {source}
          {item.paragraphs?.map(pointer => <button type="button" key={`${pointer.branchId}:${pointer.firstId}`}
            className="self-start text-primary hover:underline" onClick={() => openParagraph(pointer)}>{t("bot.memory.openSource")}</button>)}
          {history && history.length > 1 && <div className="space-y-1">
            <p className="text-xs text-muted-foreground">{t("settings.bots.memory.history")}</p>
            {history.filter(row => row.id !== item.id).map(row => <p className="border-l-2 border-border pl-2 text-xs text-muted-foreground" key={row.id}>
              <time dateTime={new Date(row.createdAt).toISOString()}>{format.format(row.createdAt)}</time> · {row.content}
              {row.inactive && !item.inactive && <button className="ml-2 text-primary hover:underline" type="button" disabled={busy}
                onClick={() => mutate(() => actions.restore(row))}>{t("bot.memory.restore")}</button>}
              {row.inactive && actions.clearHistory && <button className="ml-2 hover:text-foreground" type="button" disabled={busy}
                onClick={() => void act(async () => { await actions.clearHistory!(row.id); setHistory(rows => rows?.filter(item => item.id !== row.id)); changed(); })}>
                {t("bot.memory.clearHistory")}</button>}
            </p>)}
          </div>}
          {error && <p role="alert" className="text-destructive">{error}</p>}
          {conflict && !item.inactive && draft === undefined && !forget && <div className="space-y-2 rounded-md border border-border p-2">
            {conflict.proposal && <p className="whitespace-pre-wrap break-words">{conflict.proposal.text}</p>}
            <button type="button" className="text-primary hover:underline" onClick={() => openParagraph(conflict.paragraph)}>{t("bot.memory.conflict.source")}</button>
            <div className="flex flex-wrap gap-1.5">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => mutate(() => actions.resolve("accept"))}>
                {t(conflict.proposal ? "bot.memory.conflict.accept" : "bot.memory.conflict.acceptArchive")}
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => mutate(() => actions.resolve("keep"))}>{t("bot.memory.conflict.keep")}</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(item.content)}>{t("bot.memory.edit")}</Button>
            </div>
          </div>}
          {draft !== undefined ? <div className="space-y-2">
            <Textarea value={draft} onChange={event => setDraft(event.target.value)} rows={4} aria-label={t("bot.memory.edit")} autoFocus />
            <div className="flex gap-1.5">
              <Button size="sm" disabled={busy || !draft.trim() || draft === item.content} onClick={() =>
                mutate(async () => { await actions.update("correct", draft); setDraft(undefined); })}>{t("settings.bots.save")}</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(undefined)}>{t("settings.common.actions.cancel")}</Button>
            </div>
          </div> : forget ? <div className="space-y-2">
            <p className="text-xs text-muted-foreground">{t("bot.memory.forgetConfirm")}</p>
            {forget.preview && <ForgetMessageSelection preview={forget.preview} selected={forget.selected}
              onChange={selected => setForget({ ...forget, selected })} />}
            <div className="flex gap-1.5">
              <Button size="sm" variant="destructive" disabled={busy || !!item.paragraphs?.length && !forget.preview}
                onClick={() => mutate(() => actions.update("forget", undefined, forget.preview ? forget.selected : undefined), "forget")}>
                {t("bot.memory.forgetConfirmAction")}</Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setForget(undefined)}>{t("settings.common.actions.cancel")}</Button>
            </div>
          </div> : <div className="flex flex-wrap gap-1.5">
            {item.inactive ? <Button size="sm" variant="outline" disabled={busy} onClick={() => mutate(() => actions.restore(item))}>{t("bot.memory.restore")}</Button>
              : !conflict && <>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => setDraft(item.content)}>{t("bot.memory.edit")}</Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => mutate(() => actions.update("archive"))}>{t("bot.memory.obsolete")}</Button>
              </>}
            <Button size="sm" variant="outline" className="text-destructive" disabled={busy} onClick={() => {
              setForget({ selected: [] });
              void act(async () => {
                const preview = await actions.preview();
                if (preview && preview.revision !== item.revision) throw new Error(t("bot.memory.changed"));
                if (preview) setForget({ preview, selected: preview.selected });
              });
            }}>{t("bot.memory.forget")}</Button>
          </div>}
        </div>
      </div>
    </div>
  </>;
}
