export type Relation = "holds" | "revise" | "overturned" | `same:${number}`;
export type Statement = { text: string; trigger: string };
export interface OrganizationResult {
  labels: Map<number, Relation>;
  revised: Array<Statement & { id: number }>;
  merged: Array<Statement & { ids: number[] }>;
  new: Array<Statement & { owner: "user" | "bot" }>;
}

const invalid = (): never => { throw new Error("The memory model returned an incomplete or inconsistent organization result"); };

export function relatedGroups(labels: ReadonlyMap<number, Relation>): number[][] {
  const groups = new Map<number, number[]>();
  for (const [id, relation] of labels) {
    if (!relation.startsWith("same:")) continue;
    const seen = new Set([id]);
    let target = Number(relation.slice(5));
    for (;;) {
      const next = labels.get(target);
      if (!next || seen.has(target)) throw new Error("Memory relationships must point to an existing understanding without a cycle");
      seen.add(target);
      if (!next.startsWith("same:")) {
        if (next !== "holds" && next !== "revise") invalid();
        const group = groups.get(target) ?? [target];
        groups.set(target, [...group, id]);
        break;
      }
      const following = Number(next.slice(5));
      if (seen.has(following)) invalid();
      target = following;
    }
  }
  return [...groups.values()];
}

export function parseOrganization(text: string, ids: number[], known?: Map<number, Relation>): OrganizationResult {
  let value;
  try { value = JSON.parse(text); }
  catch { return invalid(); }
  if (!value || typeof value !== "object" || !Array.isArray(value.revised) || !Array.isArray(value.merged) || !Array.isArray(value.new)) invalid();
  const labels = known ?? new Map(Object.entries(value.labels ?? {}).map(([id, relation]) => [Number(id), relation as Relation]));
  if (labels.size !== ids.length || ids.some(id => {
    const relation = labels.get(id);
    return !relation || !/^(holds|revise|overturned|same:[1-9]\d*)$/.test(relation);
  })) invalid();
  const groups = relatedGroups(labels);
  const statement = (row: Statement) => {
    if (!row || typeof row.text !== "string" || !row.text.trim() || typeof row.trigger !== "string") invalid();
  };
  const groupedIds = new Set(groups.flat());
  const revisions = new Set(ids.filter(id => labels.get(id) === "revise" && !groupedIds.has(id)));
  for (const row of value.revised) {
    statement(row);
    if (!revisions.delete(row.id)) invalid();
  }
  if (revisions.size || groups.length !== value.merged.length) invalid();
  for (const row of value.merged) {
    statement(row);
    if (!Array.isArray(row.ids) || new Set(row.ids).size !== row.ids.length) invalid();
    const index = groups.findIndex(group => group.length === row.ids.length && group.every(id => row.ids.includes(id)));
    if (index < 0) invalid();
    groups.splice(index, 1);
  }
  for (const row of value.new) {
    statement(row);
    if (row.owner !== "user" && row.owner !== "bot") invalid();
  }
  return { labels, revised: value.revised, merged: value.merged, new: value.new };
}
