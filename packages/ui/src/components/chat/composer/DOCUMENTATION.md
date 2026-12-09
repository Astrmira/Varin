# Composer helpers and native input

`ThreadConversation` owns input delivery. `ThreadComposer` presents a draft with CodeMirror, model
and thinking controls, dictation, files and editor context. Direct Bot chats use the Bot's location.
The permission shield edits the Host's permission mode. [Conversation presentation](../../conversation/DOCUMENTATION.md)

## Ownership

`useThreadDraftStore` holds the current draft, selections and pending delivery by Host and conversation.
The Catalog owns accepted inputs, the Document Registry owns editor buffers, and the Host owns models,
skills and attachments. [Input delivery](../../../lib/agent-runtime/threadInputDelivery.ts)

## External composer

External conversations share the composer layout and support the selected Agent's model, thinking and
other reported capabilities. Preparation begins when the draft has a location and the user interacts
with it. The connection popover shows login and connection errors. Queued inputs retain their choices.

## Input composition and delivery

The composer supports commands, skills, file mentions, conversation references and editor context.
Selections retain their source identity. A new conversation is created on its first send. During a Run,
new input follows the user's queue or current-task setting; a queued message can be sent now. Drafts
and pending input remain available when delivery fails or its outcome needs reconciliation.

Editing a sent message expands its row into the conversation composer using the loaded history and
keeps the reading position.
Images keep their original attachments and resolve their bytes when needed. Sending uses the chosen
model and thinking level, and checks that the branch still has the head it had when editing began.
Escape or a click outside before sending restores the message and previous unsent draft.

## Interactive content

Interactive chat content can fill the appropriate draft or offer an explicit Send action. Edits to an
inserted range remain the user's text. [Interactive content](../../../../../../docs/interactive-content.md)

## File attachments

Picker, paste and drop can select files. At send time, original bytes are captured through the selected
Host and attached as fixed references. Failed preparation keeps the draft and selected files for retry.
Images and PDFs support preview; other files can be downloaded. Attachment actions use their enclosing
conversation's owner. [Attachments](../../../../../../docs/resources.md#immutable-attachments)
