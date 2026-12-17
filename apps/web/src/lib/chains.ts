import { useMemo } from "react";
import {
  reconcile,
  parseDependencies,
  parsePRKey,
  newId,
  type DependencyGraph,
  type StackSpec,
  type LocalEdge,
  type PRKey,
  type ReconcileResult,
} from "@nonlinear/core";
import { useApp } from "./store";
import { ensurePR } from "./github";

/** Reconciled dependency graph across every cached PR body + local edges. */
export function useChainGraph(): ReconcileResult {
  const prs = useApp((s) => s.prs);
  const localEdges = useApp((s) => s.localEdges);
  return useMemo(() => {
    const bodies = Object.values(prs).map((p) => ({ pr: { owner: p.owner, repo: p.repo, number: p.number }, body: p.body }));
    return reconcile(bodies, Object.values(localEdges));
  }, [prs, localEdges]);
}

export function blockedSet(graph: DependencyGraph, prs: Record<string, { state: string }>): Set<PRKey> {
  const out = new Set<PRKey>();
  for (const n of graph.allNodes()) {
    for (const a of graph.ancestors(n)) {
      if (prs[a]?.state !== "merged") {
        out.add(n);
        break;
      }
    }
  }
  return out;
}

/** Fetch referenced external PRs (read-only) so the chain shows real statuses. */
export async function hydrateChain(members: PRKey[], max = 8): Promise<void> {
  const prs = useApp.getState().prs;
  const missing = members.filter((m) => !prs[m] && parsePRKey(m));
  await Promise.all(missing.slice(0, max).map((m) => ensurePR(m).catch(() => undefined)));
}

export function edgeId(from: PRKey, to: PRKey): string {
  return `${from}->${to}`;
}

export function setLocalEdges(add: { from: PRKey; to: PRKey }[], remove: { from: PRKey; to: PRKey }[], declared: Set<string>): void {
  const st = useApp.getState();
  for (const e of remove) {
    const id = edgeId(e.from, e.to);
    if (declared.has(id)) st.put("localEdges", id, { from: e.from, to: e.to, removed: true } satisfies LocalEdge);
    else st.remove("localEdges", id);
  }
  for (const e of add) {
    const id = edgeId(e.from, e.to);
    st.put("localEdges", id, { from: e.from, to: e.to } satisfies LocalEdge);
  }
}

/**
 * Stable chain id for a component (persisted so the managed block id doesn't churn).
 * Reuses an id already present in any member's PR description first, so a second
 * device or teammate updates the existing managed block instead of appending another.
 */
/**
 * Managed-block id already written into members' descriptions (read-only). When
 * joined chains left several ids, the one most members carry wins (ties: smallest),
 * so the fewest descriptions change and every device picks the same id.
 */
function idInBodies(members: PRKey[]): string | null {
  const st = useApp.getState();
  const count = new Map<string, number>();
  for (const m of members) {
    const pr = st.prs[m];
    const ref = parsePRKey(m);
    if (!pr?.body || !ref) continue;
    for (const id of new Set(parseDependencies(pr.body, ref).managedBlockIds)) count.set(id, (count.get(id) ?? 0) + 1);
  }
  return [...count].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? null;
}

export function existingChainId(members: PRKey[]): string | null {
  return idInBodies(members) ?? Object.values(useApp.getState().chains).find((c) => c.members.some((x) => members.includes(x)))?.id ?? null;
}

export function chainIdFor(members: PRKey[]): string {
  const st = useApp.getState();
  const set = new Set(members);
  const existingId = idInBodies(members);
  if (existingId) {
    st.put("chains", existingId, { id: existingId, label: st.chains[existingId]?.label ?? "", members, createdAt: st.chains[existingId]?.createdAt ?? Date.now(), layout: st.chains[existingId]?.layout });
    return existingId;
  }
  const existing = Object.values(st.chains).find((c) => c.members.some((m) => set.has(m)));
  if (existing) {
    st.put("chains", existing.id, { ...existing, members });
    return existing.id;
  }
  const id = newId("chain");
  st.put("chains", id, { id, label: "", members, createdAt: Date.now() });
  return id;
}

/**
 * The layout to show for a chain: one saved on this device (synced) first, then
 * a grouped PR-Stack written into a member's managed block, else none (derived).
 */
export function savedLayout(members: PRKey[], chains: Record<string, { members: string[]; layout?: StackSpec }>, prs: Record<string, { body: string | null }>): StackSpec | null {
  const set = new Set(members);
  // Joined chains may leave several records: prefer the one covering the most of this chain.
  const overlap = (c: { members: string[] }) => c.members.filter((m) => set.has(m)).length;
  const local = Object.values(chains)
    .filter((c) => c.layout && overlap(c) > 0)
    .sort((a, b) => overlap(b) - overlap(a))[0];
  if (local?.layout) return local.layout;
  for (const m of members) {
    const body = prs[m]?.body;
    const ref = parsePRKey(m);
    if (!body || !ref) continue;
    const st = parseDependencies(body, ref).stacks.find((x) => x.managed);
    if (st) return st.tree;
  }
  return null;
}

/** Persist a chain's layout on its chain record (creating the record if needed). */
export function saveLayout(members: PRKey[], layout: StackSpec): string {
  const id = chainIdFor(members);
  const st = useApp.getState();
  const rec = st.chains[id]!;
  st.put("chains", id, { ...rec, members, layout });
  return id;
}
