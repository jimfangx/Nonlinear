/**
 * Stack layout for a chain (design §2.2): an ordered, top-down list where every
 * entry depends on everything above it. Entries are PRs or groups (sub-stacks),
 * and groups may nest. Groups are presentation only: the dependency order is
 * always the flattened list.
 *
 * Serialized form (`StackSpec`): nested arrays, e.g.
 *   [["o/testchipip#275", "o/chipyard#2390"], ["o/firesim#1904", "o/chipyard#2392"], "o/chipyard#2402"]
 * and in a PR description:
 *   PR-Stack: [o/testchipip#275 -> o/chipyard#2390] -> [o/firesim#1904 -> o/chipyard#2392] -> o/chipyard#2402
 */
import type { PRKey } from "../ids";
import type { DependencyGraph } from "./dag";

export type StackSpec = (PRKey | StackSpec)[];

export type StackItem = { kind: "pr"; id: PRKey; key: PRKey } | { kind: "group"; id: string; items: StackItem[] };

export function flattenStack(items: StackItem[]): PRKey[] {
  return items.flatMap((i) => (i.kind === "pr" ? [i.key] : flattenStack(i.items)));
}

export function flattenSpec(spec: StackSpec): PRKey[] {
  return spec.flatMap((s) => (typeof s === "string" ? [s] : flattenSpec(s)));
}

export function toSpec(items: StackItem[]): StackSpec {
  return items.map((i) => (i.kind === "pr" ? i.key : toSpec(i.items)));
}

export function hasGroups(spec: StackSpec): boolean {
  return spec.some((s) => typeof s !== "string");
}

function groupId(items: StackItem[]): string {
  return `g:${flattenStack(items).join(",")}`;
}

/** Drops empty groups and unwraps single-entry groups; recomputes group ids. */
export function normalizeStack(items: StackItem[]): StackItem[] {
  const out: StackItem[] = [];
  for (const i of items) {
    if (i.kind === "pr") {
      out.push(i);
      continue;
    }
    const inner = normalizeStack(i.items);
    if (inner.length === 0) continue;
    if (inner.length === 1) out.push(inner[0]!);
    else out.push({ kind: "group", id: groupId(inner), items: inner });
  }
  return out;
}

function fromSpec(spec: StackSpec, keep: Set<PRKey>, seen: Set<PRKey>): StackItem[] {
  const out: StackItem[] = [];
  for (const s of spec) {
    if (typeof s === "string") {
      if (!keep.has(s) || seen.has(s)) continue;
      seen.add(s);
      out.push({ kind: "pr", id: s, key: s });
    } else {
      out.push({ kind: "group", id: "", items: fromSpec(s, keep, seen) });
    }
  }
  return out;
}

/** Build items straight from a spec (no graph check), e.g. to keep editing a proposed order. */
export function stackFromSpec(spec: StackSpec): StackItem[] {
  return normalizeStack(fromSpec(spec, new Set(flattenSpec(spec)), new Set()));
}

/** True when no dependency edge points upward in `order`. */
export function orderRespectsEdges(graph: DependencyGraph, order: PRKey[]): boolean {
  const pos = new Map(order.map((k, i) => [k, i]));
  for (const k of order) {
    for (const p of graph.prerequisites(k)) {
      const pi = pos.get(p);
      if (pi !== undefined && pi > pos.get(k)!) return false;
    }
  }
  return true;
}

/**
 * Build the stack shown for a chain. A saved/declared `spec` is used when it
 * agrees with the dependency edges (members it lacks are slotted in after their
 * prerequisites). Otherwise groups are derived: each maximal run of PRs joined
 * one-to-one (a single prerequisite whose only dependent is the next PR)
 * becomes a group, and the runs are listed top-down in dependency order.
 */
export function deriveStack(graph: DependencyGraph, members: PRKey[], spec?: StackSpec | null): StackItem[] {
  const order = graph.topoOrder(members);
  if (spec && spec.length) {
    const fromSaved = fromSaved_(graph, order, spec);
    if (fromSaved) return fromSaved;
  }
  return autoStack(graph, order);
}

function fromSaved_(graph: DependencyGraph, order: PRKey[], spec: StackSpec): StackItem[] | null {
  const keep = new Set(order);
  const seen = new Set<PRKey>();
  let items = normalizeStack(fromSpec(spec, keep, seen));
  for (const k of order) {
    if (seen.has(k)) continue;
    const pr: StackItem = { kind: "pr", id: k, key: k };
    const containing = (pred: (x: PRKey) => boolean) => items.map((i, idx) => (flattenStack([i]).some(pred) ? idx : -1)).filter((x) => x >= 0);
    const prereqs = new Set(graph.prerequisites(k));
    const deps = new Set(graph.dependents(k));
    const after = containing((x) => prereqs.has(x));
    const before = containing((x) => deps.has(x));
    const at = after.length ? Math.max(...after) + 1 : before.length ? Math.min(...before) : items.length;
    items = [...items.slice(0, at), pr, ...items.slice(at)];
    seen.add(k);
  }
  items = normalizeStack(items);
  return orderRespectsEdges(graph, flattenStack(items)) ? items : null;
}

function autoStack(graph: DependencyGraph, order: PRKey[]): StackItem[] {
  const set = new Set(order);
  const preds = (k: PRKey) => graph.prerequisites(k).filter((x) => set.has(x));
  const succs = (k: PRKey) => graph.dependents(k).filter((x) => set.has(x));
  const runOf = new Map<PRKey, PRKey[]>();
  const runs: PRKey[][] = [];
  for (const k of order) {
    const ps = preds(k);
    const p = ps.length === 1 ? ps[0]! : null;
    const run = p && succs(p).length === 1 ? runOf.get(p) : undefined;
    if (run) run.push(k);
    else runs.push([k]);
    runOf.set(k, run ?? runs[runs.length - 1]!);
  }
  // Edges only enter a run at its head and leave from its tail, so listing runs by
  // their head's topological position is itself a valid dependency order.
  const pos = new Map(order.map((k, i) => [k, i]));
  runs.sort((a, b) => pos.get(a[0]!)! - pos.get(b[0]!)!);
  const items: StackItem[] = runs.length === 1
    ? runs[0]!.map((k) => ({ kind: "pr", id: k, key: k }))
    : runs.map((r) => (r.length === 1 ? { kind: "pr", id: r[0]!, key: r[0]! } : { kind: "group", id: "", items: r.map((k) => ({ kind: "pr", id: k, key: k })) }));
  return normalizeStack(items);
}

/* ---------------- edits (by item id) ---------------- */

export function findItem(items: StackItem[], id: string): StackItem | null {
  for (const i of items) {
    if (i.id === id) return i;
    if (i.kind === "group") {
      const f = findItem(i.items, id);
      if (f) return f;
    }
  }
  return null;
}

function remove(items: StackItem[], id: string): { items: StackItem[]; node: StackItem | null } {
  let node: StackItem | null = null;
  const out: StackItem[] = [];
  for (const i of items) {
    if (i.id === id) {
      node = i;
      continue;
    }
    if (i.kind === "group" && !node) {
      const r = remove(i.items, id);
      if (r.node) node = r.node;
      out.push({ ...i, items: r.items });
    } else out.push(i);
  }
  return { items: out, node };
}

export type DropWhere = "before" | "after" | "inside" | "group";

/**
 * Move item `dragId` relative to item `targetId`:
 *  - before / after: sibling of the target
 *  - inside: last entry of the target group
 *  - group: wrap the target and the dragged item in a new group (dragged goes below)
 * Returns null for a no-op or an impossible move (e.g. into itself).
 */
export function moveStackItem(items: StackItem[], dragId: string, targetId: string, where: DropWhere): StackItem[] | null {
  if (dragId === targetId) return null;
  const dragged = findItem(items, dragId);
  if (!dragged || (dragged.kind === "group" && findItem(dragged.items, targetId))) return null;
  const r = remove(items, dragId);
  const insert = (xs: StackItem[]): [StackItem[], boolean] => {
    const out: StackItem[] = [];
    let done = false;
    for (const i of xs) {
      if (i.id === targetId) {
        done = true;
        if (where === "before") out.push(r.node!, i);
        else if (where === "after") out.push(i, r.node!);
        else if (where === "inside" && i.kind === "group") out.push({ ...i, items: [...i.items, r.node!] });
        else out.push({ kind: "group", id: "", items: [i, r.node!] });
        continue;
      }
      if (i.kind === "group" && !done) {
        const [inner, d] = insert(i.items);
        done = d;
        out.push({ ...i, items: inner });
      } else out.push(i);
    }
    return [out, done];
  };
  const [next, ok] = insert(r.items);
  if (!ok) return null;
  const norm = normalizeStack(next);
  return JSON.stringify(toSpec(norm)) === JSON.stringify(toSpec(normalizeStack(items))) ? null : norm;
}

/** Swap an item with its previous (-1) or next (+1) sibling. */
export function shiftStackItem(items: StackItem[], id: string, dir: -1 | 1): StackItem[] | null {
  const walk = (xs: StackItem[]): StackItem[] | null => {
    const idx = xs.findIndex((i) => i.id === id);
    if (idx >= 0) {
      const j = idx + dir;
      if (j < 0 || j >= xs.length) return null;
      const c = [...xs];
      [c[idx], c[j]] = [c[j]!, c[idx]!];
      return c;
    }
    for (let k = 0; k < xs.length; k++) {
      const i = xs[k]!;
      if (i.kind !== "group") continue;
      const inner = walk(i.items);
      if (inner) return [...xs.slice(0, k), { ...i, items: inner }, ...xs.slice(k + 1)];
    }
    return null;
  };
  const r = walk(items);
  return r ? normalizeStack(r) : null;
}

/** Replace a group with its entries. */
export function ungroupStackItem(items: StackItem[], id: string): StackItem[] | null {
  let hit = false;
  const walk = (xs: StackItem[]): StackItem[] =>
    xs.flatMap((i) => {
      if (i.kind !== "group") return [i];
      if (i.id === id) {
        hit = true;
        return i.items;
      }
      return [{ ...i, items: walk(i.items) }];
    });
  const r = walk(items);
  return hit ? normalizeStack(r) : null;
}

/** Render a spec as a PR-Stack payload: groups in brackets, entries joined by " -> ". */
export function renderStackSpec(spec: StackSpec, label: (k: PRKey) => string): string {
  return spec.map((s) => (typeof s === "string" ? label(s) : `[${renderStackSpec(s, label)}]`)).join(" -> ");
}
