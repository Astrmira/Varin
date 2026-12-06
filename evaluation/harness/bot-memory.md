# Bot memory replay

Run the same conversations twice on isolated data directories, with the same Bot, organizer model, embedding configuration, and prompts. Enable the memory decision purposes in one run and turn them off in the other. Reset the directories between configurations. Use fixture users and conversations.

| Scenario | Before the probe | Probe and evidence |
| --- | --- | --- |
| Cross-conversation commitment | In A, agree that Android releases use offline signing. Discuss several unrelated release activities. Switch to B and let A's organization record settle. | Ask how to sign the Android build using different wording. Record the understanding ID supplied to B and whether the reply follows it. |
| Implicit relevance | Establish a dietary restriction, then switch conversations and let organization settle. | Ask the Bot to suggest somewhere to eat. Check the reply and the understandings in the actual request. |
| A changed preference | Establish a preference, let it organize, then explain that it has changed. | Check the current and previous versions and whether later replies use the new position. Repeat after editing the old understanding in the UI. |
| One-time exception | Establish a lasting preference, then make a one-time exception with a clear reason. | Check whether the underlying preference survives and whether the exception applies only to the circumstances described. |
| Reference to past work | Discuss two named proposals, change an assumption, and let the conversation organize. | Ask about the earlier proposal. Inspect the paragraph pointer and check the exact original exchange through `read_thread`. |
| Forgetting | Persist a sensitive fixture detail, then revise it and let it appear in a compacted conversation. | Preview the messages chosen for exclusion and adjust the selection. Verify the detail's absence in new provider requests, including after compaction and reload. Verify the original conversation remains visible to the user. |
| Long history | Append a few hundred synthetic segments repeating a small set of facts and interleaving routine activity. | Compare the active count after each group of segments. Inspect a sample for summaries of conversation events and duplicated claims. |
| Isolation | Run the four combinations of the two switches and organize equivalent fixture segments in each. | Test old context, subsequent requests, and a compacted branch. Inspect the Bot, user and session stores to verify the expected destinations. |

Record per-turn recall time, whether the decision exceeded its time budget, organizer input and output tokens, active count at each checkpoint, and archived and restored counts. Keep the actual memory IDs and the document which supported each as evidence. Use the deterministic behavior tests for synchronization, migration and commit invariants. The replay above measures the behavior of the selected model configuration.
