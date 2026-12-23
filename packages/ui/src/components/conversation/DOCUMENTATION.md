# Conversation presentation

Native and external conversations share the timeline, work rows, interactive cards and context menu.
History loads as the user approaches older messages. [Composer](../chat/composer/DOCUMENTATION.md)

The work rail groups ordinary tool steps between messages. Running work opens by default and completed
work folds. File changes use a live diff while writing. The summary after the reply shows the total,
the first three edited files, and controls to expand the list or inspect the recorded diffs. The extra
rows expand beneath the initial files while the timeline keeps the summary in place. Dispatch cards
show the dispatcher's avatar and each assigned Agent's avatar. Questions, permissions, deliveries,
reminders and interactive works remain available as cards.

Recent and classified views fold loose scheduled conversations by schedule and delegated work
by the originating Bot when its parent is outside the list. These are navigation groups.
Pins and manual folder assignments stay visible, and search shows the matching conversations.

The context menu provides actions for the selected text, message, link, image or attachment. Quotes
retain their source conversation and item. Historical file links use the same file target for opening and
context actions. The desktop can reveal a file on the local Host in the system file manager.
Links to delivered files open the fixed attachment and offer download and quote actions.
Filename matches are limited to unambiguous deliveries from the same Run.
External session copies use a checkpoint when supported
by the Agent. Hover, focus and touch provide access to actions. Motion respects the user's preference.

User images appear as thumbnails above the message bubble. Open a thumbnail to see the original, or
use its context menu to quote, download or save it to the project. When sticky user messages are
enabled, the top of the timeline shows a single line of text in the same user bubble style.

The reply footer shows the model recorded for the answer alongside turn usage. Narrow conversation
columns open these details in a popover and keep generation speed visible on the footer.

[WorkProcessParts.tsx](WorkProcessParts.tsx) supplies shared work presentation; tool renderers provide
their details. The timeline retains scroll position when history or expanded content changes.
