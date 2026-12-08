# Scheduled Tasks module

The Host discovers project and Bot schedules and prepares their Sources. The native Calendar owns
occurrences, execution and status. [Bot schedules](../../../../../docs/bot.md#schedules-event-watches--follow-ups)

## Ownership

GUI definitions live in project configuration; Markdown loops live under `.agents/loops/`.
[runtime.ts](runtime.ts) discovers and watches these assets, while [calendar-owner.ts](calendar-owner.ts)
connects them to the native Calendar. Bot home directories use the same Calendar.

## Definition and execution

Schedules support one-time, daily, weekly and cron recurrence with an explicit time zone and missed-run
policy. A schedule can start new work with a selected model and Source, or continue an existing
conversation and branch. The editor initializes these choices from the opening conversation or the
Host's defaults. Saved unavailable selections remain visible for the user to change.

Sources can use the project or a registered workspace on an available Host. The execution retains its
selected Source and model. A new-work occurrence creates its own conversation. Bot schedule results are
listed under their definition and link to the original execution.

## Recurrence and receipts

[recurrence.ts](recurrence.ts) calculates UTC occurrences, including time-zone transitions. Run-now
starts an occurrence and returns its conversation identity; its status follows the actual work.
Disabling a schedule holds future delivery. Deleting a definition retains already produced results.
Cancelling an occurrence leaves its recurring definition available.

## Failure and lifecycle boundaries

Invalid assets and preparation failures are reported in the schedule view. An invalid replacement of
a previously valid Markdown loop retains the last valid definition until repaired. [Schedule routes](routes.ts)
