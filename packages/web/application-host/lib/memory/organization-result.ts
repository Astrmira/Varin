export type Relation = "holds" | "revise" | "overturned" | `same:${number}`;
export type Statement = { text: string; trigger: string };
export interface OrganizationResult {
  labels: Map<number, Relation>;
  revised: Array<Statement & { id: number }>;
  merged: Array<Statement & { ids: number[] }>;
  new: Array<Statement & { owner: "user" | "bot" }>;
  rejected: number;
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const statement = (row: Record<string, unknown>): Statement | undefined =>
  typeof row.text === "string" && row.text.trim() && typeof row.trigger === "string"
    ? { text: row.text.trim(), trigger: row.trigger.trim() } : undefined;

function rootOf(labels: ReadonlyMap<number, Relation>, id: number) {
  const seen = new Set<number>();
  while (!seen.has(id)) {
    seen.add(id);
    const label = labels.get(id);
    if (!label) return undefined;
    if (!label.startsWith("same:")) return { id, label };
    id = Number(label.slice(5));
  }
  return undefined;
}

export function relatedGroups(labels: ReadonlyMap<number, Relation>): number[][] {
  const groups = new Map<number, number[]>();
  for (const [id, relation] of labels) {
    if (!relation.startsWith("same:")) continue;
    const root = rootOf(labels, id);
    if (!root || root.label === "overturned") continue;
    const group = groups.get(root.id) ?? [root.id];
    group.push(id);
    groups.set(root.id, group);
  }
  return [...groups.values()];
}

/** A well-formed JSON reply can still settle the parts it explained. */
export function parseOrganization(text: string, ids: number[], known?: ReadonlyMap<number, Relation>): OrganizationResult {
  const decoded: unknown = JSON.parse(text);
  const value = object(decoded);
  let rejected = decoded === value ? 0 : 1;
  rejected += ["revised", "merged", "new"].filter(key => key in value && !Array.isArray(value[key])).length;
  const supplied = new Map<number, unknown>();
  if (!known) for (const [key, label] of Object.entries(object(value.labels))) {
    const id = Number(key);
    if (!Number.isSafeInteger(id) || String(id) !== key) { rejected++; continue; }
    supplied.set(id, label);
  }
  const provided = known ?? supplied;
  const validIds = new Set(ids);
  rejected += [...provided.keys()].filter(id => !validIds.has(id)).length;
  const labels = new Map<number, Relation>();
  for (const id of validIds) {
    const value = provided.get(id);
    if (typeof value === "string" && /^(holds|revise|overturned|same:[1-9]\d*)$/.test(value)) labels.set(id, value as Relation);
    else { rejected++; labels.set(id, "holds"); }
  }
  const declared = new Map(labels);
  for (const [id, label] of declared) {
    if (!label.startsWith("same:")) continue;
    const root = rootOf(declared, id);
    if (!root || root.label === "overturned") {
      rejected++;
      labels.set(id, root ? "overturned" : "holds");
    } else labels.set(id, `same:${root.id}`);
  }
  const groups = relatedGroups(labels);
  const revised = new Map<number, Statement & { id: number }>();
  const merges = new Map<string, Statement & { ids: number[] }>();
  const groupKey = (ids: number[]) => ids.slice().sort((a, b) => a - b).join(",");
  const expected = new Map(groups.map(ids => [groupKey(ids), ids]));
  for (const input of list(value.merged)) {
    const row = object(input);
    const body = statement(row);
    const ids = list(row.ids);
    const members = [...new Set(ids.filter((id): id is number => typeof id === "number" && validIds.has(id)))];
    rejected += ids.length - members.length;
    const key = groupKey(members);
    const group = expected.get(key);
    if (!body || !group || merges.has(key)) { rejected++; continue; }
    merges.set(key, { ...body, ids: group });
  }
  for (const [key, group] of expected) {
    if (merges.has(key)) continue;
    rejected++;
    for (const id of group.slice(1)) labels.set(id, "holds");
  }
  const mergedIds = new Set([...merges.values()].flatMap(row => row.ids));
  for (const input of list(value.revised)) {
    const row = object(input);
    const body = statement(row);
    if (!body || typeof row.id !== "number" || labels.get(row.id) !== "revise" || mergedIds.has(row.id) || revised.has(row.id)) {
      rejected++;
      continue;
    }
    revised.set(row.id, { ...body, id: row.id });
  }
  for (const [id, label] of labels) {
    if (label === "revise" && !mergedIds.has(id) && !revised.has(id)) {
      labels.set(id, "holds");
      rejected++;
    }
  }
  const added: OrganizationResult["new"] = [];
  const distinct = new Set<string>();
  for (const input of list(value.new)) {
    const row = object(input);
    const body = statement(row);
    if (!body || (row.owner !== "bot" && row.owner !== "user") || distinct.has(body.text.toLowerCase())) { rejected++; continue; }
    distinct.add(body.text.toLowerCase());
    added.push({ ...body, owner: row.owner });
  }
  return { labels, revised: [...revised.values()], merged: [...merges.values()], new: added, rejected };
}
