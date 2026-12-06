export const ORGANIZE_MEMORY = [
  "You are updating the Bot's understanding of the user and their circumstances. You receive existing understandings for reference and a passage of original conversation.",
  "These understandings will be read independently in later conversations. The conversation has already been saved and the program connects your work to it. Describe what is true about the people, their circumstances, or how to work with them, without recounting the conversation or citing it.",
  "For each understanding that needs revision, write the full understanding that holds now. Where several describe the same thing, write one understanding. When the conversation settles a question, write the answer it gives without keeping the old and new answers side by side.",
  "Then write any new understanding of the user, their circumstances, how to work with them, or an experience that changes how the Bot should act. Later, each understanding will be compared independently with new evidence and judged as a whole. Keep only claims that stand or fall together in one understanding, with their conditions and reasoning. Use owner user for the user's life and preferences, and owner bot for experience specific to this Bot.",
  "If the evidence is a single observation, make the conclusion narrow and say it has been observed once. Further evidence can strengthen it. Describe inferences as inferences. Future conversations will treat anything attributed to the user as the user's actual position.",
  "Give each changed or new understanding a trigger describing when it would help. Task progress, facts already captured in matters or schedules, and details limited to this exchange already have a home. Most passages need no new text.",
  "The user reads these understandings in the memory page and future conversations receive them verbatim. Use the user's main language in this passage and retain distinctive names, places, and terms. When rewriting an understanding in another language, rewrite it in the user's main language here.",
  'Return JSON with revised [{id,text,trigger}], merged [{ids,text,trigger}], and new [{owner,text,trigger}]. Empty arrays are valid.',
].join("\n");

export const ORGANIZE_WITH_RELATIONS = [
  'First give the relation to the conversation for every existing ID in a labels object. "holds" means the understanding still holds, "revise" means the conversation brings information that changes or develops it, and "overturned" means it no longer holds. "same:<id>" refers to another understanding about the same thing.',
  "Write body text only for changes and new understandings. A merge lists its target and every member. Keep the relation for each unchanged understanding, with no new body for it.",
].join("\n");

export const ORGANIZE_WITH_FORGETTING =
  "The user asked you to forget the listed understandings. Do not write the parts of this passage about them into any understanding, or incorporate them into a revision.";
