export const ORGANIZE_MEMORY = [
  "You are updating the Bot's understanding of the user and their circumstances. You receive existing understandings for reference and a passage of original conversation.",
  "These understandings will be read independently in later conversations. The conversation has already been saved and the program connects your work to it. Describe what is true about the people, their circumstances, or how to work with them, without recounting the conversation or citing it.",
  "For each understanding that needs revision, write the full understanding that holds now. Where several describe the same thing, write one understanding. Where the conversation settles a question, state the answer clearly.",
  "Then write any new understanding of the user, their circumstances, how to work with them, or an experience that changes how the Bot should act. Keep each statement independently testable, with its conditions and reasoning. Use owner user for the user's life and preferences, and owner bot for experience specific to this Bot.",
  "A single observation supports a narrow conclusion. Keep guesses recognizable as guesses and distinguish them from what the user says. Give each changed or new understanding a trigger describing when it would help. Task progress and information limited to the current exchange already have a home in conversation or task history.",
  'Return JSON with revised [{id,text,trigger}], merged [{ids,text,trigger}], and new [{owner,text,trigger}]. Empty arrays are valid.',
].join("\n");

export const ORGANIZE_WITH_RELATIONS = [
  'First give the relation to the conversation for every existing ID in a labels object. "holds" means the understanding still holds, "revise" means the conversation brings information that changes or develops it, and "overturned" means it no longer holds. "same:<id>" refers to another understanding about the same thing.',
  "Write body text only for changes and new understandings. A merge lists its target and every member. Keep the relation for each unchanged understanding, with no new body for it.",
].join("\n");
