import React from "react";
import type { BotMemoryForgetPreview, BotMemoryParagraph, BotMemoryReport } from "@varin/application-client";
import { getCurrentIntlLocale, useI18n } from "@/lib/i18n";

export function MemoryOrganizationReport({ report, openParagraph }: {
  report: BotMemoryReport;
  openParagraph(pointer: BotMemoryParagraph): void;
}) {
  const { t } = useI18n();
  const format = new Intl.DateTimeFormat(getCurrentIntlLocale(), { dateStyle: "medium", timeStyle: "short" });
  const latest = report.records[0];
  return <details className="mx-2 my-2 text-sm">
    <summary className="cursor-pointer">{t("bot.memory.organization.title")}</summary>
    <div className="space-y-2 pb-2 pt-2">
      <p role="status">{t(`bot.memory.decision.${report.decision ?? latest?.decision ?? "unconfigured"}`)}</p>
      {latest && <p>{t("bot.memory.organization.active", { count: latest.active })}</p>}
      {!!report.restorations && <p>{t("bot.memory.organization.restorations", { count: report.restorations })}</p>}
      {!!report.recall?.rounds && <p>{t("bot.memory.organization.recall", {
        time: Math.round(report.recall.elapsedMs / report.recall.rounds),
        timeouts: report.recall.timeouts, corrections: report.recall.corrections,
      })}</p>}
      {report.records.map((row, index) => <article key={`${row.paragraph.branchId}:${row.at}:${index}`} className="space-y-1 rounded-md border p-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <time dateTime={new Date(row.at).toISOString()}>{format.format(row.at)}</time>
          <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => openParagraph(row.paragraph)}>{t("bot.memory.openSource")}</button>
        </div>
        <p className="text-muted-foreground">{t("bot.memory.organization.changes", {
          added: row.added.length, revised: row.revised.length, merged: row.merged.length, archived: row.archived.length,
          rejected: row.rejected, active: row.active,
        })}</p>
        {row.decision === "failed" && <p className="text-muted-foreground">{t("bot.memory.decision.failed")}</p>}
        {row.conflicts.length > 0 && <p role="status">{t("bot.memory.organization.conflicts", { count: row.conflicts.length })}</p>}
      </article>)}
    </div>
  </details>;
}

export function ForgetMessageSelection({ preview, selected, onChange }: {
  preview: BotMemoryForgetPreview; selected: string[]; onChange(ids: string[]): void;
}) {
  const { t } = useI18n();
  return <fieldset className="max-h-52 space-y-1 overflow-auto rounded-md border p-2">
    <legend className="px-1 text-xs">{t("bot.memory.forgetMessages")}</legend>
    {preview.messages.map(message => <label key={message.id} className="flex cursor-pointer gap-2 rounded p-1 text-sm hover:bg-interactive-hover">
      <input type="checkbox" checked={selected.includes(message.id)}
        onChange={event => onChange(event.currentTarget.checked ? [...selected, message.id] : selected.filter(id => id !== message.id))} />
      <span className="whitespace-pre-wrap break-words">{message.text}</span>
    </label>)}
  </fieldset>;
}
