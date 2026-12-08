export const arrangementTargetKey = (target: { threadId: string; branchId: string }) =>
  JSON.stringify([target.threadId, target.branchId]);
