import { defaultPadding, normalizeGroups } from '../../../shared/canvas-groups.ts';
import type { CanvasDocument, CanvasEdge, CanvasGroup, CanvasNode } from '@shared/types';
import { markGridSplit, restoreGridSplit } from './gridSplitEdit';

export interface CanvasHistorySnapshot {
  recoveryBase?: Pick<CanvasHistorySnapshot, 'nodes' | 'edges' | 'groups' | 'fields'> | CanvasDocument;
  gridSplit?: { ids: string[]; action: 'remove' | 'restore' };
  groups?: CanvasDocument['groups'];
  groupEdit?: { groups: NonNullable<CanvasDocument['groups']>; moved: Pick<CanvasNode, 'id' | 'position'>[]; copy?: boolean };
  fields?: Pick<CanvasDocument, 'name' | 'viewport' | 'consistencyLock'>;
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

export function recoveryFields({ name, viewport, consistencyLock }: Pick<CanvasDocument, 'name' | 'viewport' | 'consistencyLock'>) {
  return { name, viewport, consistencyLock };
}

export function historyEdit(current: CanvasDocument, snapshot: CanvasHistorySnapshot) {
  const split = snapshot.gridSplit && restoreGridSplit(current, snapshot, snapshot.gridSplit);
  const target = split?.target ?? restoreGroupEdit(current, snapshot);
  const inverse: CanvasHistorySnapshot = split?.inverse ?? structuredClone(snapshot.groupEdit ? groupHistory(current, target, snapshot.groupEdit.copy) : {
    fields: target.fields && recoveryFields(current),
    nodes: current.nodes, edges: current.edges, groups: current.groups,
  });
  const { nodes, edges, groups = [], fields } = target;
  const edit = { ...current, ...structuredClone({ ...(fields && recoveryFields(fields)), nodes, edges, groups }) };
  if (snapshot.gridSplit) markGridSplit(edit, snapshot.gridSplit);
  return { edit, inverse };
}

// Group commands own membership, presentation and the positions they moved.
// Keep the live graph when undoing them, even after another editor has saved.
export function groupHistory(before: CanvasDocument, after: CanvasHistorySnapshot, copy?: boolean): CanvasHistorySnapshot {
  const { nodes, edges, groups = [] } = before;
  const moved = copy ? [] : after.nodes.flatMap(({ id, position }, i) =>
    nodes[i]?.position === position ? [] : [{ id, position }]);
  return { nodes, edges, groups, groupEdit: { groups: after.groups ?? [], moved, copy } };
}

export function groupOwners(groups: CanvasDocument['groups']) {
  const owners = new Map<string, string>();
  for (const group of groups ?? []) {
    for (const id of group.nodeIds) owners.set(id, group.id);
  }
  return owners;
}

const sides = ['left', 'top', 'right', 'bottom'] as const;

function samePadding(a: CanvasGroup['padding'], b: CanvasGroup['padding']) {
  if (!a || !b) return !a && !b;
  return sides.every(side => a[side] === b[side]);
}

// Put back each margin that nobody has changed since this command ran,
// falling back to defaultPadding when a group had no explicit padding.
function restorePadding(before: CanvasGroup['padding'], written: CanvasGroup['padding'], live: CanvasGroup['padding']) {
  const prev = before ?? defaultPadding;
  const base = written ?? defaultPadding;
  const saved = live ?? defaultPadding;
  const next = { ...saved };
  for (const side of sides) {
    if (saved[side] === base[side]) next[side] = prev[side];
  }
  const restored = !before && sides.every(side => next[side] === defaultPadding[side]) ? undefined : next;
  // If undo would not change any numeric margin, keep whether the live padding
  // is explicit or implicit so the frame stays anchored the same way.
  const restoredMargins = restored ?? defaultPadding;
  if (sides.every(side => restoredMargins[side] === saved[side])) return live;
  return restored;
}

// A remote margin can equal the value written by an earlier group edit. Once a
// resize is visible, keep that margin through the remaining undos or redos.
export function remainingHistory(current: CanvasDocument, snapshot: CanvasHistorySnapshot, rest: CanvasHistorySnapshot[]) {
  if (!snapshot.groupEdit || !rest.length) return rest;
  const live = new Map(current.groups?.map(g => [g.id, g.padding]));
  const resized = new Map<string, Partial<NonNullable<CanvasGroup['padding']>>>();
  for (const { id, padding } of snapshot.groupEdit.groups) {
    if (!live.has(id)) continue;
    const saved = live.get(id) ?? defaultPadding;
    const written = padding ?? defaultPadding;
    for (const side of sides) {
      if (saved[side] !== written[side]) resized.set(id, { ...resized.get(id), [side]: saved[side] });
    }
  }
  if (!resized.size) return rest;

  // Pin both ends of each edit, including the first resize from the default margins.
  const rebase = (group: CanvasGroup) => {
    const margins = resized.get(group.id);
    return margins ? { ...group, padding: { ...(group.padding ?? defaultPadding), ...margins } } : group;
  };
  return rest.map(entry => {
    const edit = entry.groupEdit;
    if (!edit || !edit.groups.some(g => resized.has(g.id))) return entry;
    return { ...entry, groups: entry.groups?.map(rebase), groupEdit: { ...edit, groups: edit.groups.map(rebase) } };
  });
}

export function restoreGroupEdit(current: CanvasDocument, snapshot: CanvasHistorySnapshot): CanvasHistorySnapshot {
  if (snapshot.fields) return snapshot;
  const edit = snapshot.groupEdit;
  // Ordinary edits only own membership changes caused by adding or removing
  // nodes. Project the old groups onto the live nodes to detect remote edits.
  const groups = edit?.groups ?? normalizeGroups(snapshot.groups, current.nodes);
  let { nodes, edges } = snapshot;
  // A member copy also adds a node, so restore the graph from the snapshot.
  if (edit && !edit.copy) {
    const moved = new Map(edit.moved.map(n => [n.id, n.position]));
    const previous = new Map(nodes.map(n => [n.id, n.position]));
    nodes = current.nodes.map(n => {
      const after = moved.get(n.id), position = previous.get(n.id);
      return position && after?.x === n.position.x && after.y === n.position.y ? { ...n, position } : n;
    });
    edges = current.edges;
  }
  const live = new Map(current.groups?.map(g => [g.id, g]));
  const after = new Map(groups.map(g => [g.id, g]));
  // Restore a node's previous group only if nobody has reassigned it since.
  const writtenOwner = groupOwners(groups);
  const liveOwner = groupOwners(current.groups);
  const reassigned = (id: string) => writtenOwner.get(id) !== liveOwner.get(id);
  const restored = (snapshot.groups ?? []).flatMap(group => {
    const saved = live.get(group.id);
    live.delete(group.id);
    const base = after.get(group.id);
    if (base && !saved) return [];
    const next = { ...(saved ?? group) };
    if (JSON.stringify(group.nodeIds) !== JSON.stringify(base?.nodeIds)) {
      next.nodeIds = [...group.nodeIds.filter(id => !reassigned(id)), ...saved?.nodeIds.filter(reassigned) ?? []];
    }
    // Revert only fields that still have the value written by this command.
    if (edit && base && saved) {
      for (const key of ['name', 'color', 'padding'] as const) {
        if (key === 'padding') {
          // Padding objects can list the same sides in a different order.
          if (samePadding(base.padding, saved.padding)) next.padding = group.padding;
          // A rename or other command that never changed padding must keep the
          // live margins, including whether those margins are explicit or implicit.
          else if (!samePadding(group.padding, base.padding)) {
            next.padding = restorePadding(group.padding, base.padding, saved.padding);
          }
          continue;
        }
        if (JSON.stringify(base[key]) === JSON.stringify(saved[key])) Reflect.set(next, key, group[key]);
      }
    }
    return [next];
  });
  for (const g of live.values()) restored.push({ ...g, nodeIds: g.nodeIds.filter(reassigned) });
  return { nodes, edges, groups: normalizeGroups(restored, nodes) };
}
