import { useEffect, useMemo, useState, type DragEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  applyMutation,
  deriveStack,
  diffEdges,
  flattenStack,
  moveStackItem,
  parsePRRef,
  parsePRKey,
  prKey,
  renderStackSpec,
  shiftStackItem,
  toSpec,
  ungroupStackItem,
  upsertManagedBlock,
  DependencyGraph,
  type ChainMutation,
  type DropWhere,
  normalizeStack,
  stackFromSpec,
  type PRKey,
  type StackItem,
  type StackSpec,
} from "@nonlinear/core";
import { useApp } from "../lib/store";
import { useChainGraph, hydrateChain, setLocalEdges, chainIdFor, edgeId, existingChainId, savedLayout, saveLayout } from "../lib/chains";
import { cachedCapabilities, deferredNotice, freshCapabilities, writeChainBlock, WriteBlocked, describeError } from "../lib/github";
import { Modal, SyncChip, memberState } from "./ui";

const short = (k: PRKey) => {
  const r = parsePRKey(k);
  return r ? `${r.repo}#${r.number}` : k;
};

/**
 * A chain as an editable top-down stack (merge order). Drag rows (drop on the
 * top/bottom edge to place before/after, the middle of a PR to group, a group's
 * header to add to it), use ↑/↓, collapse or ungroup groups. Every edit is
 * handed to `onChange`; nothing is saved here.
 */
function StackList({
  stack,
  onChange,
  selected,
  isNew,
  compact,
  links,
  details,
  actions,
}: {
  stack: StackItem[];
  onChange: (next: StackItem[]) => void;
  selected?: PRKey;
  isNew?: PRKey;
  compact?: boolean;
  links?: boolean;
  details?: (k: PRKey) => ReactNode;
  actions?: (k: PRKey, pos: number) => ReactNode;
}) {
  const prs = useApp((s) => s.prs);
  const flat = useMemo(() => flattenStack(stack), [stack]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [dragId, setDragId] = useState<string | null>(null);
  const [over, setOver] = useState<{ id: string; where: DropWhere } | null>(null);
  const propose = (next: StackItem[] | null) => {
    if (next) onChange(next);
  };

  const zone = (e: DragEvent<HTMLElement>, item: StackItem): DropWhere => {
    const r = e.currentTarget.getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    if (item.kind === "group") return y < 0.4 ? "before" : "inside";
    return y < 0.3 ? "before" : y > 0.7 ? "after" : "group";
  };
  const dnd = (item: StackItem) => ({
    draggable: true,
    onDragStart: (e: DragEvent<HTMLElement>) => {
      e.stopPropagation();
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", item.id);
      setDragId(item.id);
    },
    onDragEnd: () => {
      setDragId(null);
      setOver(null);
    },
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!dragId || dragId === item.id) return;
      e.preventDefault();
      e.stopPropagation();
      const where = zone(e, item);
      if (over?.id !== item.id || over.where !== where) setOver({ id: item.id, where });
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((o) => (o?.id === item.id ? null : o));
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
      const where = zone(e, item);
      const from = dragId;
      setDragId(null);
      setOver(null);
      if (from) propose(moveStackItem(stack, from, item.id, where));
    },
  });
  const dropStyle = (id: string): React.CSSProperties => {
    if (over?.id !== id) return {};
    if (over.where === "before") return { boxShadow: "0 -2px 0 var(--accent)" };
    if (over.where === "after") return { boxShadow: "0 2px 0 var(--accent)" };
    return { outline: "2px dashed var(--accent)", outlineOffset: 1 };
  };
  const handle = <span className="faint" style={{ cursor: "grab", userSelect: "none" }} title="Drag to reorder. Drop onto a PR to group them; onto a group to add to it." aria-hidden>⋮⋮</span>;

  const moveButtons = (item: StackItem, siblings: StackItem[], idx: number): ReactNode => (
    <>
      <button className="btn ghost sm" disabled={idx === 0} title="Merge earlier" aria-label={`Move ${item.kind === "pr" ? short(item.key) : "group"} up`} onClick={() => propose(shiftStackItem(stack, item.id, -1))}>
        ↑
      </button>
      <button className="btn ghost sm" disabled={idx === siblings.length - 1} title="Merge later" aria-label={`Move ${item.kind === "pr" ? short(item.key) : "group"} down`} onClick={() => propose(shiftStackItem(stack, item.id, 1))}>
        ↓
      </button>
    </>
  );

  const renderItems = (items: StackItem[]): ReactNode =>
    items.map((item, idx) => {
      if (item.kind === "group") {
        const keys = flattenStack(item.items);
        const open = !collapsed.has(item.id);
        const hasSel = (selected && keys.includes(selected)) || (isNew && keys.includes(isNew));
        const merged = keys.filter((k) => prs[k]?.state === "merged").length;
        const label = keys.length === 2 ? `${short(keys[0]!)} → ${short(keys[1]!)}` : `${short(keys[0]!)} → … → ${short(keys[keys.length - 1]!)}`;
        const toggle = () =>
          setCollapsed((c) => {
            const n = new Set(c);
            if (n.has(item.id)) n.delete(item.id);
            else n.add(item.id);
            return n;
          });
        return (
          <div key={item.id} className="col" style={{ gap: 6, opacity: dragId === item.id ? 0.5 : 1 }}>
            <div {...dnd(item)} className="panel row small" style={{ padding: "4px 8px", borderStyle: "dashed", borderColor: hasSel && !open ? "var(--accent)" : undefined, ...dropStyle(item.id) }}>
              {handle}
              <button className="btn ghost sm" aria-expanded={open} aria-label={open ? "Collapse group" : "Expand group"} onClick={toggle}>
                {open ? "▾" : "▸"}
              </button>
              <span className="grow ellipsis mono" title={keys.join(" → ")}>{label}</span>
              <span className="faint">{keys.length} PRs{merged ? ` · ${merged} merged` : ""}</span>
              {!compact && moveButtons(item, items, idx)}
              {!compact && (
                <button className="btn ghost sm" title="Ungroup" onClick={() => propose(ungroupStackItem(stack, item.id))}>
                  ungroup
                </button>
              )}
            </div>
            {open && (
              <div className="col" style={{ gap: 6, marginLeft: 10, paddingLeft: 8, borderLeft: "2px solid var(--border)" }}>
                {renderItems(item.items)}
              </div>
            )}
          </div>
        );
      }
      const m = item.key;
      const p = prs[m];
      const ms = memberState(p);
      const ref = parsePRKey(m)!;
      const isSel = m === selected;
      const fresh = m === isNew;
      const pos = flat.indexOf(m);
      const label = <><b>{ref.repo}#{ref.number}</b> <span className="muted">{p?.title ?? "(not loaded)"}</span></>;
      return (
        <div key={m} {...dnd(item)} className="panel" style={{ padding: "6px 8px", borderColor: isSel || fresh ? "var(--accent)" : undefined, background: isSel ? "var(--accent-2)" : undefined, opacity: dragId === m ? 0.5 : 1, ...dropStyle(m) }}>
          <div className="row small">
            {handle}
            <span className="faint mono">{pos + 1}.</span>
            {isSel || !links ? <span className="grow ellipsis" aria-current={isSel ? "true" : undefined} title={p?.title}>{label}</span> :
            <Link to={`/pr/${ref.owner}/${ref.repo}/${ref.number}`} draggable={false} className="grow ellipsis" title={p?.title}>{label}</Link>}
            {fresh && <span className="chip accent">new</span>}
            <span className={`chip ${ms.cls}`}>{ms.label}</span>
          </div>
          {!compact && details?.(m)}
          {!compact && (
            <div className="row" style={{ gap: 2, marginTop: 2 }}>
              {moveButtons(item, items, idx)}
              {actions?.(m, pos)}
            </div>
          )}
        </div>
      );
    });

  return <>{renderItems(stack)}</>;
}

/**
 * The same chain panel appears for every chain member (§2.2), highlighting the
 * selected PR. The chain is a top-down stack: the order merge buttons get
 * clicked, so each PR depends on everything above it. Groups (sub-stacks, which
 * may nest) fold into one row; they never change that order. Every change,
 * including adding a prerequisite, opens a preview where the merge order can
 * still be adjusted before anything is written to GitHub (§2.3).
 */
export function ChainPanel({ pr, compact }: { pr: PRKey; compact?: boolean }) {
  const { graph, disagreements, rejected, warnings } = useChainGraph();
  const prs = useApp((s) => s.prs);
  const chains = useApp((s) => s.chains);
  const members = useMemo(() => graph.component(pr), [graph, pr]);
  const saved = useMemo(() => savedLayout(members, chains, prs), [members, chains, prs]);
  const stack = useMemo(() => deriveStack(graph, members, saved), [graph, members, saved]);
  const flat = useMemo(() => flattenStack(stack), [stack]);
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState<ChainMutation | null>(null);

  useEffect(() => {
    void hydrateChain(members);
  }, [members.join(",")]);

  const myWarnings = warnings.filter((w) => members.includes(w.pr));
  const myDis = disagreements.filter((d) => members.includes(d.from) || members.includes(d.to));
  const myRejected = rejected.filter((r) => members.includes(r.edge.from) || members.includes(r.edge.to));
  // Adjacent PRs in the stack with no declared dependency between them: the order is only shown, not saved.
  const undeclared = flat.some((k, i) => i > 0 && !graph.ancestors(k).has(flat[i - 1]!));

  const reorder = (next: StackItem[], added?: PRKey): ChainMutation => ({ kind: "reorder", order: flattenStack(next), layout: toSpec(next), added, addedTo: added ? pr : undefined });

  /**
   * Adding a prerequisite keeps the current stack exactly as shown and appends the
   * new PR at the bottom, together with the chain it already belongs to (as one
   * group, in that chain's own order). The user drags it into place in the preview.
   */
  const addPrerequisite = (pre: PRKey) => {
    if (flat.includes(pre)) {
      setPending(reorder(stack, pre)); // already in this chain: just let them move it
      return;
    }
    const theirs = graph.component(pre).filter((k) => !flat.includes(k));
    void hydrateChain(theirs);
    const tail = deriveStack(graph, theirs, savedLayout(theirs, chains, prs));
    const block: StackItem[] = tail.length > 1 ? [{ kind: "group", id: "", items: tail }] : tail;
    setPending(reorder(normalizeStack([...stack, ...block]), pre));
  };

  const details = (m: PRKey) => {
    const prereqs = graph.prerequisites(m).filter((x) => members.includes(x));
    if (!prereqs.length) return null;
    return (
      <div className="row small" style={{ flexWrap: "wrap", marginTop: 4 }}>
        <span className="faint">after</span>
        {prereqs.map((x) => {
          const e = graph.edge(x, m)!;
          return (
            <span key={x} className="row" style={{ gap: 4 }}>
              <span className="mono">{short(x)}</span>
              <SyncChip s={e.sync} />
              {e.source === "inferred" && <span className="chip warn">inferred</span>}
              <button className="btn ghost sm" title="Remove dependency" onClick={() => setPending({ kind: "remove-edge", from: x, to: m })}>
                ✕
              </button>
            </span>
          );
        })}
      </div>
    );
  };
  const actions = (m: PRKey, pos: number) =>
    pos > 0 && (
      <button className="btn ghost sm" title="Split chain here" onClick={() => setPending({ kind: "split", at: m, members: flat })}>
        ✂ split
      </button>
    );

  return (
    <div className="col" style={{ gap: 6 }}>
      <div className="row">
        <h3 className="h3" style={{ margin: 0 }}>
          Chain {members.length > 1 ? `· ${members.length} PRs` : ""}
        </h3>
        <span className="spacer" />
        <button className="btn sm" onClick={() => setAdding(true)}>
          + Prerequisite
        </button>
      </div>
      {members.length <= 1 && <div className="faint small">No dependencies detected. Add a prerequisite or declare <code>Depends-On: owner/repo#123</code> in the PR description.</div>}
      {members.length > 1 && !compact && <div className="faint small">Merge order, top to bottom: each PR depends on everything above it. Drag to reorder; drop onto a PR to group.</div>}
      {members.length > 1 && <StackList stack={stack} onChange={(n) => setPending(reorder(n))} selected={pr} compact={compact} links details={details} actions={actions} />}
      {members.length > 1 && undeclared && (
        <div className="row small faint" style={{ flexWrap: "wrap" }}>
          <span className="grow">Some neighbours in this order have no declared dependency, so it isn't saved yet.</span>
          <button className="btn sm" onClick={() => setPending(reorder(stack))}>
            Save this order
          </button>
        </div>
      )}
      {myDis.map((d, i) => (
        <div key={i} className="banner warn small">
          ⚠ {d.message}: {d.from} ↔ {d.to} (declared in {d.sources.join(", ")})
        </div>
      ))}
      {myRejected.map((r, i) => (
        <div key={i} className="banner err small">
          {r.error.message}
        </div>
      ))}
      {!compact && myWarnings.slice(0, 4).map((w, i) => (
        <div key={i} className="faint small">
          {w.pr} line {w.line}: {w.message}
        </div>
      ))}
      {adding && (
        <AddPrereq
          pr={pr}
          onClose={() => setAdding(false)}
          onAdd={(pre) => {
            setAdding(false);
            addPrerequisite(pre);
          }}
        />
      )}
      {pending && <MutationPreview mutation={pending} graph={graph} members={members} saved={saved} onClose={() => setPending(null)} />}
    </div>
  );
}

function AddPrereq({ pr, onClose, onAdd }: { pr: PRKey; onClose: () => void; onAdd: (k: PRKey) => void }) {
  const [v, setV] = useState("");
  const self = parsePRKey(pr)!;
  const ref = parsePRRef(v, { owner: self.owner, repo: self.repo });
  return (
    <Modal
      title={`Add prerequisite to ${pr}`}
      onClose={onClose}
      footer={
        <button className="btn primary" disabled={!ref} onClick={() => ref && onAdd(prKey(ref))}>
          Preview
        </button>
      }
    >
      <input autoFocus className="input" style={{ width: "100%" }} placeholder="owner/repo#123, #123 or a GitHub PR URL" value={v} onChange={(e) => setV(e.target.value)} />
      <p className="faint small">Any public PR may be referenced, including in organizations you don't belong to. If you can't edit the upstream PR, the edge stays local or is anchored in the writable downstream PR.</p>
    </Modal>
  );
}

function MutationPreview({ mutation: initial, graph, members: chainMembers, saved, onClose }: { mutation: ChainMutation; graph: DependencyGraph; members: PRKey[]; saved: StackSpec | null; onClose: () => void }) {
  const prs = useApp((s) => s.prs);
  const toast = useApp((s) => s.toast);
  // Re-render when a repo's permission arrives (cachedCapabilities reads this).
  useApp((s) => s.repos);
  const [busy, setBusy] = useState(false);
  const [writeGitHub, setWriteGitHub] = useState(true);
  // A reorder (including a newly added prerequisite) stays editable here until Save.
  const [order, setOrder] = useState<StackItem[] | null>(() => (initial.kind === "reorder" && initial.layout ? stackFromSpec(initial.layout) : null));
  const added = initial.kind === "reorder" ? initial.added : undefined;
  const addedTo = initial.kind === "reorder" ? initial.addedTo : undefined;
  const mutation: ChainMutation = order ? { kind: "reorder", order: flattenStack(order), layout: toSpec(order), added, addedTo } : initial;
  const finalOrder = order ? flattenStack(order) : [];
  const belowTarget = !!(added && addedTo && finalOrder.indexOf(added) > finalOrder.indexOf(addedTo));
  const members = [...new Set([...chainMembers, ...(mutation.kind === "reorder" ? mutation.order : [])])];

  const current = graph.edges().filter((e) => members.includes(e.from) || members.includes(e.to)).map((e) => ({ from: e.from, to: e.to }));
  const next = applyMutation(current, mutation);
  const d = diffEdges(current, next);
  const declared = new Set(graph.edges().filter((e) => e.source !== "local").map((e) => edgeId(e.from, e.to)));

  // Validate acyclicity of the result.
  const check = DependencyGraph.from(next.map((e) => ({ ...e, source: "local", confidence: 1, sync: "local-only" })));
  const cycleErr = check.rejected[0]?.error.message;

  // Determine which PR bodies would change (writable PRs only).
  const affected = [...new Set(next.flatMap((e) => [e.from, e.to]).concat(d.removed.flatMap((e) => [e.from, e.to])))];
  const comp = check.graph;
  const layout = mutation.kind === "reorder" && mutation.layout ? mutation.layout : saved;
  // Stack written to each PR: the (possibly grouped) layout when it still fits the new edges.
  const stackOf = (compMembers: PRKey[]) => {
    const items = deriveStack(comp, compMembers, layout);
    return { stack: flattenStack(items), layout: toSpec(items) };
  };
  const bodyChanges = affected
    .map((k) => {
      const p = prs[k];
      const r = parsePRKey(k)!;
      const repoKey = `${r.owner}/${r.repo}`.toLowerCase();
      const caps = cachedCapabilities(repoKey);
      const prereqs = comp.prerequisites(k);
      const compMembers = comp.component(k);
      return { key: k, pr: p, canEdit: caps.has("can-edit-metadata"), prereqs, ...stackOf(compMembers) };
    })
    .filter((x) => x.pr && x.pr.state === "open" && (x.prereqs.length > 0 || (x.pr.body ?? "").includes("chain:start")));

  // The stored permission can be missing or stale (a repo first seen while signed out, or before you
  // got access, stays read-only), so re-check each repo whenever the preview opens.
  const affectedRepos = [...new Set(affected.map((k) => { const r = parsePRKey(k)!; return `${r.owner}/${r.repo}`.toLowerCase(); }))].sort().join(" ");
  useEffect(() => {
    for (const rk of affectedRepos.split(" ").filter(Boolean)) {
      if (useApp.getState().settings_().authMode !== "anonymous") void freshCapabilities(rk).catch(() => undefined);
    }
  }, [affectedRepos]);

  // Same id the write will use, so the preview replaces the existing block instead of showing a second one.
  const previewId = existingChainId(members) ?? "chain_preview";

  const save = async () => {
    setBusy(true);
    try {
      setLocalEdges(d.added, d.removed, declared);
      if (mutation.kind === "reorder" && mutation.layout) saveLayout(mutation.order, mutation.layout);
      if (writeGitHub) {
        const chainId = chainIdFor(comp.topoOrder(comp.component(members[0]!)));
        for (const b of bodyChanges.filter((x) => x.canEdit)) {
          const res = await writeChainBlock(b.key, b.pr!.body ?? "", { chainId, dependsOn: b.prereqs, stack: b.stack, layout: b.layout });
          const notice = deferredNotice(res, `${b.key} update`);
          if (notice) toast("warn", notice);
          else if ("kind" in res && res.kind === "conflict") toast("error", `${b.key}: ${res.reason} Resolve before re-saving.`);
          else toast("success", `Updated managed block in ${b.key}`);
        }
      }
      onClose();
    } catch (e) {
      toast("error", e instanceof WriteBlocked ? e.message : describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Preview chain change"
      onClose={onClose}
      wide
      footer={
        <>
          <label className="row small grow">
            <input type="checkbox" checked={writeGitHub} onChange={(e) => setWriteGitHub(e.target.checked)} /> Write managed blocks to PRs I can edit
          </label>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !!cycleErr} onClick={() => void save()}>
            {busy ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      {cycleErr && <div className="banner err">{cycleErr}</div>}
      {order && (
        <>
          <h3 className="h3">Merge order (top first)</h3>
          <div className="faint small" style={{ marginBottom: 6 }}>
            {added ? `${short(added)} (new) and the PRs it already depends on are at the bottom; your existing order is unchanged. ` : ""}
            Drag or use ↑/↓ to change the order; the dependencies and descriptions below follow it. Nothing is sent to GitHub until Save.
          </div>
          <div className="col" style={{ gap: 6 }}>
            <StackList stack={order} onChange={setOrder} isNew={added} />
          </div>
          <div className="mono small faint" style={{ whiteSpace: "pre-wrap", marginTop: 6 }}>{renderStackSpec(toSpec(order), short)}</div>
          {belowTarget && (
            <div className="banner warn small" style={{ marginTop: 6 }}>
              {short(added!)} is still below {short(addedTo!)}, so {short(addedTo!)} would merge first and {short(added!)} would not be its prerequisite. Drag {short(added!)} above {short(addedTo!)}.
            </div>
          )}
        </>
      )}
      <h3 className="h3">Graph mutations</h3>
      <ul className="mono small">
        {d.added.map((e) => (
          <li key={`a${e.from}${e.to}`} style={{ color: "var(--ok)" }}>
            + {e.from} → {e.to}
          </li>
        ))}
        {d.removed.map((e) => (
          <li key={`r${e.from}${e.to}`} style={{ color: "var(--err)" }}>
            − {e.from} → {e.to}
          </li>
        ))}
        {!d.added.length && !d.removed.length && <li className="faint">No change</li>}
      </ul>
      <h3 className="h3">GitHub description changes</h3>
      {bodyChanges.length === 0 && <div className="faint small">No PR descriptions would change.</div>}
      {bodyChanges.map((b) => {
        const after = upsertManagedBlock(b.pr!.body, { chainId: previewId, dependsOn: b.prereqs, stack: b.stack, layout: b.layout });
        return (
          <div key={b.key} className="panel pad" style={{ marginBottom: 8 }}>
            <div className="row small">
              <b>{b.key}</b>
              <span className="spacer" />
              {b.canEdit ? <span className="chip ok">will update</span> : <span className="chip">read-only → stays local only</span>}
            </div>
            {b.canEdit && <pre className="mono small" style={{ whiteSpace: "pre-wrap", maxHeight: 160, overflow: "auto" }}>{after.slice(Math.max(0, after.indexOf("<!-- nonlinear:chain:start")))}</pre>}
          </div>
        );
      })}
      <div className="faint small">Only a block carrying the same managed ID is replaced; all other description text is preserved. The current description is fetched again immediately before each write.</div>
    </Modal>
  );
}
