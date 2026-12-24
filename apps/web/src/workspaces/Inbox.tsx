import { NavIcon } from "../components/NavIcon";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useVirtualizer } from "@tanstack/react-virtual";
import { CATEGORY_LABELS, prPercentReviewed, summarizeEvents, classify, isSnoozed, isUnread, newId, type Category, type PRSnapshot } from "@nonlinear/core";
import { useApp, useSettings, type RepositoryView } from "../lib/store";
import { findSubmoduleRepos } from "../lib/submodules";
import { refreshRepos, refreshIssues, describeError } from "../lib/github";
import { IssueList, IssueDetail } from "./InboxIssues";
import { useChainGraph, blockedSet, hydrateChain } from "../lib/chains";
import { useActions } from "../lib/keys";
import { RepoPicker } from "../components/RepoPicker";
import { Split, Modal, CIChip, ReviewChip, PRStateChip, timeAgo } from "../components/ui";
import { PRDetail } from "./PRDetail";

const CATS: Category[] = ["needs-my-review", "my-drafts", "my-open", "awaiting-review", "waiting-for-ci", "ci-failing", "changes-requested", "ready-to-merge", "blocked-by-chain", "all-open"];

export function Inbox() {
  const { viewId } = useParams();
  const views = useApp((s) => s.views);
  const nav = useNavigate();
  const [editing, setEditing] = useState<RepositoryView | null>(null);
  const [params, setParams] = useSearchParams();
  const requested = params.get("pr");
  const creating = params.has("newView");
  const [draft] = useState(newView);
  const closeEditor = () => {
    setEditing(null);
    if (creating) setParams((previous) => {
      const next = new URLSearchParams(previous);
      next.delete("newView");
      return next;
    }, { replace: true });
  };
  const editor = (creating || editing) && <ViewEditor view={creating ? draft : editing!} onClose={closeEditor} />;
  const view = viewId ? views[viewId] : Object.values(views).sort((a, b) => a.createdAt - b.createdAt)[0];

  useEffect(() => {
    if (!viewId && view && !creating) nav(`/inbox/${view.id}${params.size ? "?" + params : ""}`, { replace: true });
  }, [viewId, view, nav, creating, params]);

  if (!view && requested) {
    return <div className="inbox-layout inbox-without-view">
      <aside className="empty">Create a repository view to populate the Inbox.</aside>
      <InboxDetail itemKey={requested} close={() => nav("/inbox", { replace: true })} />
      {editor}
    </div>;
  }
  if (!view) {
    return (
      <div className="page">
        <div className="panel pad" style={{ maxWidth: 720, margin: "40px auto" }}>
          <h1 className="h1">Create your first repository view</h1>
          <p className="muted">
            A view is a named set of repositories across any organizations. Public repositories work without signing in and without installing anything into those organizations.
          </p>
          <button className="btn primary" onClick={() => setEditing(newView())}>
            Create a view
          </button>
        </div>
        {editor}
      </div>
    );
  }
  return <><InboxView key={view.id} view={view} onEdit={() => setEditing(view)} requested={requested} />{editor}</>;
}

function newView(): RepositoryView {
  return { id: newId("view"), name: "New view", repos: [], category: "all-open", groupBy: "none", sort: "updated", releaseLens: null, createdAt: Date.now() };
}

function InboxView({ view, onEdit, requested }: { view: RepositoryView; onEdit: () => void; requested: string | null }) {
  const prs = useApp((s) => s.prs);
  const prLocal = useApp((s) => s.prLocal);
  const prEvents = useApp((s) => s.prEvents);
  const releases = useApp((s) => s.releases);
  const cards = useApp((s) => s.cards);
  const settings = useSettings();
  const put = useApp((s) => s.put);
  const patch = useApp((s) => s.patch);
  const toast = useApp((s) => s.toast);
  const [params, setParams] = useSearchParams();
  const { graph } = useChainGraph();
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<Category>(view.category === "issues" ? "all-open" : ((view.category as Category) ?? "all-open"));
  const [showIssues, setShowIssues] = useState(view.category === "issues");
  const currentIssue = params.get("issue");
  const issues = useApp((s) => s.issues);
  const issueCount = useMemo(() => {
    const set = new Set(view.repos.map((r) => r.toLowerCase()));
    return Object.values(issues).filter((i) => i.state === "open" && set.has(`${i.owner}/${i.repo}`.toLowerCase())).length;
  }, [issues, view.repos]);
  const selectIssue = (key: string | null) => setParams((existing) => {
    const next = new URLSearchParams(existing);
    if (key) next.set("issue", key);
    else next.delete("issue");
    return next;
  }, { replace: true });
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  // Collapsed groups are remembered per view (settings.layout.inboxCollapsed[viewId]).
  const collapsedSaved = (settings.layout.inboxCollapsed as Record<string, string[]> | undefined)?.[view.id];
  const collapsed = useMemo(() => new Set(collapsedSaved ?? []), [collapsedSaved]);
  const setCollapsed = useCallback((update: Set<string> | ((old: Set<string>) => Set<string>)) => {
    const state = useApp.getState();
    const layout = state.settings_().layout;
    const all = (layout.inboxCollapsed as Record<string, string[]> | undefined) ?? {};
    const old = new Set(all[view.id] ?? []);
    const next = typeof update === "function" ? update(old) : update;
    if (next === old) return;
    state.setSettings({ layout: { ...layout, inboxCollapsed: { ...all, [view.id]: [...next] } } });
  }, [view.id]);
  const current = requested;
  const activePR = current ? prs[current] : undefined;

  const repoSet = useMemo(() => new Set(view.repos), [view.repos]);
  const viewPRs = useMemo(() => Object.values(prs).filter((p) => repoSet.has(`${p.owner}/${p.repo}`.toLowerCase())), [prs, repoSet]);
  const blocked = useMemo(() => blockedSet(graph, prs), [graph, prs]);
  // A prerequisite Nonlinear hasn't loaded (e.g. in a repository outside this view) would count as
  // unmerged and wrongly mark the PR "Blocked by chain". Load those prerequisites with the view.
  const hydrated = useRef(new Set<string>());
  useEffect(() => {
    if (!useApp.getState().online) return;
    const missing = new Set<string>();
    for (const p of viewPRs) for (const a of graph.ancestors(p.key)) if (!prs[a] && !hydrated.current.has(a)) missing.add(a);
    if (!missing.size) return;
    const batch = [...missing].slice(0, 30);
    batch.forEach((k) => hydrated.current.add(k));
    void hydrateChain(batch, batch.length);
  }, [viewPRs, graph, prs]);
  const ctx = useMemo(() => ({ me: settings.me, myTeams: settings.myTeams, blockedByChain: blocked, policy: settings.policy }), [settings.me, settings.myTeams, blocked, settings.policy]);
  const cats = useMemo(() => new Map(viewPRs.map((p) => [p.key, classify(p, ctx)])), [viewPRs, ctx]);

  // Release lens (§2.1): PRs referenced by release-tagged cards + their direct deps.
  const lensSet = useMemo(() => {
    if (!view.releaseLens) return null;
    const s = new Set<string>();
    for (const c of Object.values(cards)) if (c.releases.includes(view.releaseLens)) c.prs.forEach((p) => s.add(p));
    for (const k of [...s]) graph.prerequisites(k).forEach((p) => s.add(p));
    return s;
  }, [view.releaseLens, cards, graph]);

  const counts = useMemo(() => {
    const m = new Map<Category, number>();
    for (const [k, cs] of cats) {
      if (!showSnoozed && isSnoozed(prLocal[k])) continue;
      for (const c of cs) m.set(c, (m.get(c) ?? 0) + 1);
    }
    return m;
  }, [cats, prLocal, showSnoozed]);

  const list = useMemo(() => {
    const ql = q.toLowerCase();
    let xs = viewPRs.filter((p) => cats.get(p.key)?.has(cat));
    if (!showSnoozed) xs = xs.filter((p) => !isSnoozed(prLocal[p.key]));
    if (lensSet) xs = xs.filter((p) => lensSet.has(p.key));
    if (ql) xs = xs.filter((p) => `${p.key} ${p.title} ${p.author} ${p.labels.join(" ")} ${p.headRef}`.toLowerCase().includes(ql));
    const sorter: Record<RepositoryView["sort"], (a: PRSnapshot, b: PRSnapshot) => number> = {
      updated: (a, b) => b.updatedAt.localeCompare(a.updatedAt),
      created: (a, b) => b.createdAt.localeCompare(a.createdAt),
      repo: (a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }),
    };
    xs.sort((a, b) => Number(!!prLocal[b.key]?.pinned) - Number(!!prLocal[a.key]?.pinned) || sorter[view.sort](a, b));
    if (requested && activePR && !xs.some((p) => p.key === requested)) xs.unshift(activePR);
    return xs;
  }, [requested, activePR, viewPRs, cats, cat, q, prLocal, showSnoozed, view.sort, lensSet]);

  const groups = useMemo(() => {
    const groups = new Map<string, { key: string; label: string; prs: PRSnapshot[] }>();
    const chainGroups = new Map<string, { key: string; label: string }>();
    const releaseIds = new Map<string, Set<string>>();
    if (view.groupBy === "release") {
      for (const card of Object.values(cards)) {
        if (card.deleted) continue;
        for (const pr of card.prs) {
          const ids = releaseIds.get(pr) ?? new Set<string>();
          for (const id of card.releases) ids.add(id);
          releaseIds.set(pr, ids);
        }
      }
    }
    for (const pr of list) {
      let key: string = view.groupBy;
      let label = "";
      if (view.groupBy === "repo") {
        key = `repo:${pr.owner}/${pr.repo}`;
        label = `${pr.owner}/${pr.repo}`;
      } else if (view.groupBy === "chain") {
        let chain = chainGroups.get(pr.key);
        if (!chain) {
          const members = graph.component(pr.key);
          const order = graph.topoOrder(members);
          chain = members.length > 1
            ? { key: `chain:${[...members].sort()[0]}`, label: `Chain · ${order.map((member) => member.split("/").at(-1)).join(" → ")}` }
            : { key: "chain:unlinked", label: "Unchained" };
          for (const member of members) chainGroups.set(member, chain);
        }
        key = chain.key;
        label = chain.label;
      } else if (view.groupBy === "release") {
        const ids = [...(releaseIds.get(pr.key) ?? [])].sort();
        key = `release:${ids.join(",")}`;
        label = ids.length ? ids.map((id) => releases[id]?.name ?? id).join(", ") : "No release";
      }
      const group = groups.get(key) ?? { key, label, prs: [] };
      group.prs.push(pr);
      groups.set(key, group);
    }
    // Groups keep the list's order (a Map iterates in insertion order), so the group with the
    // newest PR comes first; catch-all groups go last.
    const catchAll = new Set(["chain:unlinked", "release:"]);
    return [...groups.values()].sort((a, b) => Number(catchAll.has(a.key)) - Number(catchAll.has(b.key)));
  }, [list, view.groupBy, cards, graph, releases]);

  const refreshing = useRef(false);
  const lastRefresh = useRef(0);
  /** `quiet`: a background refresh, with no progress text and no error toasts. */
  const refresh = async (only?: string[], quiet = false) => {
    const targets = only ?? view.repos;
    if (!targets.length || (quiet && refreshing.current)) return;
    refreshing.current = true;
    lastRefresh.current = Date.now();
    if (!quiet) setBusy("Refreshing…");
    try {
      const r = await refreshRepos(targets, quiet ? undefined : (p) => setBusy(`Refreshing ${p.done}/${p.total}…`));
      if (r.errors.length && !quiet) toast("warn", r.errors.slice(0, 3).join("\n"));
      const ri = await refreshIssues(targets);
      if (ri.errors.length && !r.errors.length && !quiet) toast("warn", ri.errors.slice(0, 3).join("\n"));
    } catch (e) {
      if (!quiet) toast("error", describeError(e));
    } finally {
      refreshing.current = false;
      if (!quiet) setBusy(null);
    }
  };

  // Keep the lists current while the Inbox is open, so a PR someone merged or closed leaves
  // "Needs my review" by itself: every 3 minutes while visible, and on returning to the window.
  // Unchanged lists cost one conditional request per repository.
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    const tick = (minGap: number) => {
      if (document.visibilityState !== "visible" || !useApp.getState().online) return;
      if (Date.now() - lastRefresh.current < minGap) return;
      void refreshRef.current(undefined, true);
    };
    const timer = window.setInterval(() => tick(150_000), 180_000);
    const onVisible = () => tick(60_000);
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [view.id]);

  // Repositories added to this view (e.g. its submodules) are fetched right away.
  const knownRepos = useRef(new Set(view.repos));
  useEffect(() => {
    const added = view.repos.filter((r) => !knownRepos.current.has(r));
    view.repos.forEach((r) => knownRepos.current.add(r));
    if (added.length && useApp.getState().online) void refresh(added);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.repos.join(",")]);

  useEffect(() => {
    const newest = Math.max(0, ...viewPRs.map((p) => p.fetchedAt));
    if (!requested && Date.now() - newest > 10 * 60_000 && useApp.getState().online) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.id]);

  const entries = useMemo(() => groups.flatMap((group): ({ group: typeof group } | { pr: PRSnapshot })[] => [
    ...(group.label ? [{ group }] : []),
    ...(collapsed.has(group.key) ? [] : group.prs.map((pr) => ({ pr }))),
  ]), [groups, collapsed]);

  const visiblePRs = entries.flatMap((entry) => "pr" in entry ? [entry.pr] : []);
  const focus = visiblePRs.findIndex((p) => p.key === current);
  const selectPR = (key: string | null) => {
    if (key === current) return;
    setParams((existing) => {
      const next = new URLSearchParams(existing);
      if (key) next.set("pr", key);
      else next.delete("pr");
      return next;
    }, { replace: true });
  };

  useActions({
    next: () => { if (visiblePRs.length) selectPR(visiblePRs[Math.min(visiblePRs.length - 1, focus + 1)]!.key); },
    prev: () => { if (visiblePRs.length) selectPR(visiblePRs[Math.max(0, focus - 1)]!.key); },
  });

  useEffect(() => {
    if (!activePR) return;
    const { prLocal, put } = useApp.getState();
    const group = groups.find((entry) => entry.prs.some((pr) => pr.key === activePR.key));
    if (group) setCollapsed((old) => {
      if (!old.has(group.key)) return old;
      const next = new Set(old);
      next.delete(group.key);
      return next;
    });
    put("prLocal", activePR.key, { ...prLocal[activePR.key], lastViewedAt: Date.now(), lastViewedUpdatedAt: activePR.updatedAt });
  }, [activePR?.key]);

  const bulk = (fn: (k: string) => void) => {
    const keys = selected.size ? [...selected] : current ? [current] : [];
    keys.forEach(fn);
    setSelected(new Set());
  };

  const parentRef = useRef<HTMLDivElement>(null);
  const virt = useVirtualizer({
    count: entries.length,
    getScrollElement: () => parentRef.current,
    getItemKey: (index) => {
      const entry = entries[index]!;
      return "group" in entry ? entry.group.key : entry.pr.key;
    },
    estimateSize: (index) => "group" in entries[index]! ? 36 : 46,
    overscan: 12,
  });
  const selectedIndex = entries.findIndex((entry) => "pr" in entry && entry.pr.key === current);
  useEffect(() => { if (selectedIndex >= 0) virt.scrollToIndex(selectedIndex, { align: "auto" }); }, [selectedIndex, virt]);
  const newest = Math.max(0, ...viewPRs.map((p) => p.fetchedAt));

  const listPane = (
    <div ref={parentRef} className="inbox-list" aria-label="Pull requests" tabIndex={-1}>
      {!list.length && <div className="empty">{viewPRs.length ? "No PRs in this category." : busy ? busy : "No cached PRs yet. Refresh to fetch."}</div>}
      <div style={{ height: virt.getTotalSize(), position: "relative" }}>
        {virt.getVirtualItems().map((vi) => {
          const entry = entries[vi.index]!;
          const style = { position: "absolute" as const, top: 0, left: 0, right: 0, transform: `translateY(${vi.start}px)` };
          if ("group" in entry) {
            const group = entry.group;
            const closed = collapsed.has(group.key);
            return <div key={vi.key} style={style} data-index={vi.index} ref={virt.measureElement}>
              <button className="inbox-group" aria-expanded={!closed} onClick={() => {
                const next = new Set(collapsed);
                if (closed) next.delete(group.key);
                else {
                  next.add(group.key);
                  if (group.prs.some((pr) => pr.key === current)) selectPR(null);
                }
                setCollapsed(next);
              }}><span aria-hidden="true">{closed ? "▸" : "▾"}</span> <span className="ellipsis">{group.label}</span><span className="faint">{group.prs.length}</span></button>
            </div>;
          }
          const p = entry.pr;
          const unread = isUnread(p, prLocal[p.key]);
          return (
            <div key={vi.key} style={style} data-index={vi.index} ref={virt.measureElement}>
              <div
                aria-current={current === p.key ? "true" : undefined}
                className={`list-row inbox-pr-row ${current === p.key ? "selected" : ""} ${current === p.key ? "focused" : ""}`}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey) {
                    const s = new Set(selected);
                    s.has(p.key) ? s.delete(p.key) : s.add(p.key);
                    setSelected(s);
                    return;
                  }
                  selectPR(p.key);
                }}
              >
                <input type="checkbox" aria-label={`Select ${p.key}`} checked={selected.has(p.key)} onClick={(e) => e.stopPropagation()} onChange={() => { const s = new Set(selected); s.has(p.key) ? s.delete(p.key) : s.add(p.key); setSelected(s); }} />
                <span className="dot" style={{ background: unread ? "var(--accent)" : "transparent" }} title={unread ? "Updated since you last viewed" : ""} />
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="ellipsis">
                    {prLocal[p.key]?.pinned && <span className="pr-pin-icon" role="img" aria-label="Pinned"><NavIcon name="pin" /></span>}
                    <b style={{ fontWeight: unread ? 600 : 500 }}>{p.title}</b>
                  </div>
                  <div className="faint small ellipsis">
                    {p.owner}/{p.repo}#{p.number} · {p.author} · {timeAgo(p.updatedAt)}
                    {blocked.has(p.key) && " · ⛓ blocked"}
                  </div>
                  {(() => {
                    const sum = summarizeEvents(prEvents[p.key] ?? [], prLocal[p.key]?.lastViewedAt);
                    return sum ? <div className="small ellipsis" style={{ color: "var(--accent)" }} title="Since you last viewed">↳ {sum}</div> : null;
                  })()}
                </div>
                <PRStateChip pr={p} />
                <MyReviewChip pr={p} />
                <ReviewChip d={p.reviewDecision} />
                <CIChip ci={p.ci} />
              </div>
            </div>
          );
        })}
      </div>
      {view.groupBy === "repo" && (() => {
        const shown = new Set(groups.map((g) => g.key.toLowerCase()));
        const empty = view.repos.filter((r) => !shown.has(`repo:${r}`.toLowerCase()));
        return empty.length ? <div className="faint small inbox-empty-repos" title={empty.join("\n")}>No {cat === "all-open" ? "open" : "matching"} PRs in {empty.length} repositor{empty.length === 1 ? "y" : "ies"}: {empty.map((r) => r.split("/").pop()).join(", ")}</div> : null;
      })()}
    </div>
  );

  return (
    <>
      <div className="toolbar">
        <h1 className="toolbar-title">{view.name}</h1>
        <button className="btn sm" onClick={onEdit}>
          Edit view
        </button>
        <input className="input" style={{ width: 240 }} data-workspace-search placeholder={showIssues ? "Filter issues…" : "Filter PRs…"} value={q} onChange={(e) => setQ(e.target.value)} />
        {!showIssues && <>
        <select className="input" value={view.groupBy} onChange={(e) => patch("views", view.id, { groupBy: e.target.value as RepositoryView["groupBy"] })} aria-label="Group by">
          <option value="none">No grouping</option>
          <option value="repo">Group by repository</option>
          <option value="chain">Group by chain</option>
          <option value="release">Group by release</option>
        </select>
        </>}
        <select className="input" value={view.sort} onChange={(e) => patch("views", view.id, { sort: e.target.value as RepositoryView["sort"] })} aria-label="Sort">
          <option value="updated">Recently updated</option>
          <option value="created">Newest</option>
          <option value="repo">Repository</option>
        </select>
        {!showIssues && <>
        <select className="input" value={view.releaseLens ?? ""} onChange={(e) => patch("views", view.id, { releaseLens: e.target.value || null })} aria-label="Release lens" title="Show only pull requests attached to cards in this release, plus their direct prerequisites.">
          <option value="">No release filter</option>
          {Object.values(releases).map((r) => (
            <option key={r.id} value={r.id}>
              Release: {r.name}
            </option>
          ))}
        </select>
        <label className="row small">
          <input type="checkbox" checked={showSnoozed} onChange={(e) => setShowSnoozed(e.target.checked)} /> snoozed
        </label>
        </>}
        <span className="spacer" />
        {selected.size > 0 && <span className="small muted">{selected.size} selected</span>}
        {!showIssues && <button className="btn sm" onClick={() => bulk((k) => put("prLocal", k, { ...prLocal[k], pinned: !prLocal[k]?.pinned }))}>
          <NavIcon name="pin" /> Pin
        </button>}
        <span className="faint small">{newest ? `fetched ${timeAgo(newest)}` : "never fetched"}</span>
        <button className="btn sm" disabled={!!busy} onClick={() => void refresh()}>
          {busy ?? "↻ Refresh"}
        </button>
      </div>
      <div className="tabs" role="tablist">
        {CATS.map((c) => (
          <button
            key={c}
            role="tab"
            aria-selected={!showIssues && cat === c}
            className={`tab ${!showIssues && cat === c ? "active" : ""}`}
            onClick={() => {
              setCat(c);
              setShowIssues(false);
              selectIssue(null);
              selectPR(null);
              patch("views", view.id, { category: c });
            }}
          >
            {CATEGORY_LABELS[c]} <span className="faint">{counts.get(c) ?? 0}</span>
          </button>
        ))}
        <button role="tab" aria-selected={showIssues} className={`tab inbox-issues-tab ${showIssues ? "active" : ""}`} onClick={() => {
          setShowIssues(true);
          selectPR(null);
          patch("views", view.id, { category: "issues" });
          if (!issueCount && useApp.getState().online) void refreshIssues(view.repos);
        }}>
          Issues <span className="faint">{issueCount}</span>
        </button>
      </div>
      <div className="inbox-layout">
        {showIssues ? (
          <Split id="inbox" initial={0.46} showSecond={!!currentIssue}>
            <IssueList repos={view.repos} query={q} current={currentIssue} onSelect={selectIssue} sort={view.sort} />
            {currentIssue && <InboxDetail itemKey={currentIssue} kind="issue" close={() => selectIssue(null)} />}
          </Split>
        ) : (
          <Split id="inbox" initial={0.46} showSecond={!!current}>
            {listPane}
            {current && <InboxDetail itemKey={current} close={() => selectPR(null)} />}
          </Split>
        )}
      </div>
    </>
  );
}

function InboxDetail({ itemKey, kind = "pr", close }: { itemKey: string; kind?: "pr" | "issue"; close: () => void }) {
  const ref = useRef<HTMLElement>(null);
  const closeDetail = useCallback(() => {
    const pane = ref.current;
    if (pane?.contains(document.activeElement)) {
      pane.closest(".inbox-layout")?.querySelector<HTMLElement>(".inbox-list")?.focus({ preventScroll: true });
    }
    close();
  }, [close]);
  useEffect(() => {
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || !ref.current || ref.current.closest("[inert]") ||
          document.querySelector(".overlay:not([inert])")) return;
      event.preventDefault();
      closeDetail();
    };
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [closeDetail]);
  const what = kind === "pr" ? "Pull request details" : "Issue details";
  return <section ref={ref} className="inbox-detail" aria-label={what}>
    <div className="inbox-detail-header"><span>{what}</span><button className="btn ghost sm" onClick={closeDetail} aria-label={`Close ${what.toLowerCase()}`} title={`Close ${what.toLowerCase()}`}>✕</button></div>
    {kind === "pr" ? <PRDetail key={itemKey} prKey={itemKey} /> : <IssueDetail key={itemKey} issueKey={itemKey} />}
  </section>;
}

function ViewEditor({ view, onClose }: { view: RepositoryView; onClose: () => void }) {
  const [name, setName] = useState(view.name);
  const [repos, setRepos] = useState(view.repos);
  const put = useApp((s) => s.put);
  const remove = useApp((s) => s.remove);
  const exists = !!useApp.getState().views[view.id];
  const nav = useNavigate();
  return (
    <Modal
      title={exists ? "Edit view" : "New view"}
      onClose={onClose}
      wide
      footer={
        <>
          {exists && (
            <button
              className="btn danger"
              onClick={() => {
                remove("views", view.id);
                onClose();
                nav("/inbox");
              }}
            >
              Delete view
            </button>
          )}
          <span className="spacer" />
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={!name.trim()}
            onClick={() => {
              put("views", view.id, { ...view, name: name.trim(), repos });
              onClose();
              nav(`/inbox/${view.id}`);
            }}
          >
            Save
          </button>
        </>
      }
    >
      <div className="col">
        <label className="col" style={{ gap: 4 }}>
          <span className="small muted">Name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <RepoPicker value={repos} onChange={setRepos} />
        <AddSubmodules repos={repos} onAdd={(found) => setRepos((cur) => [...cur, ...found.filter((k) => !cur.some((c) => c.toLowerCase() === k))])} />
      </div>
    </Modal>
  );
}

/** Your private review progress on this PR, once you've started (Review tab). */
function MyReviewChip({ pr }: { pr: PRSnapshot }) {
  const progress = useApp((s) => s.reviews[pr.key]);
  if (!progress || !Object.keys(progress.files).length) return null;
  const pct = Math.round(prPercentReviewed(progress, pr.changedFiles) * 100);
  const outdated = progress.headSha !== pr.headSha;
  const done = pct >= 100 && !outdated;
  return (
    <span className={`chip my-review-chip ${done ? "ok" : outdated ? "warn" : ""}`}
      title={`${pct}% of this PR reviewed by you${outdated ? ". New commits since your last review: re-check the changed parts." : ""}`}>
      {done ? "✓ reviewed" : `${pct}% reviewed`}{outdated ? " ⟳" : ""}
    </span>
  );
}

/** View editor: add every submodule repository of a selected repository (optionally nested ones too). */
function AddSubmodules({ repos, onAdd }: { repos: string[]; onAdd: (found: string[]) => void }) {
  const [root, setRoot] = useState("");
  const [nested, setNested] = useState(true);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const toast = useApp((s) => s.toast);
  const chosen = repos.includes(root) ? root : repos[0] ?? "";
  if (!repos.length) return null;
  const run = async () => {
    setBusy(true);
    setResult(null);
    try {
      const scan = await findSubmoduleRepos(chosen, { nested });
      const fresh = scan.repos.filter((k) => !repos.some((r) => r.toLowerCase() === k));
      onAdd(fresh);
      const parts = [
        !scan.repos.length ? `${chosen} has no submodules on GitHub`
          : !fresh.length ? `All ${scan.repos.length} submodule repositor${scan.repos.length === 1 ? "y is" : "ies are"} already in the view`
          : `Added ${fresh.length} submodule repositor${fresh.length === 1 ? "y" : "ies"}${fresh.length < scan.repos.length ? ` (${scan.repos.length - fresh.length} already in the view)` : ""}`,
        scan.skipped.length ? `${scan.skipped.length} not on GitHub skipped` : "",
        scan.errors.length ? `couldn't read ${scan.errors.join(", ")}` : "",
      ].filter(Boolean);
      setResult(parts.join(" · ") + ".");
    } catch (e) {
      toast("error", describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="panel pad col add-submodules" style={{ gap: 6 }}>
      <b className="small">Add submodules</b>
      <div className="row small" style={{ flexWrap: "wrap" }}>
        <span className="faint">Add every submodule of</span>
        <select className="input" aria-label="Repository whose submodules to add" value={chosen} onChange={(e) => setRoot(e.target.value)}>
          {repos.map((r) => <option key={r} value={r}>{r}</option>)}
        </select>
        <label className="row"><input type="checkbox" checked={nested} onChange={(e) => setNested(e.target.checked)} /> include nested submodules</label>
        <button type="button" className="btn sm" disabled={busy || !chosen} onClick={() => void run()}>{busy ? "Reading .gitmodules…" : "Add submodules"}</button>
      </div>
      {result && <div className="faint small" role="status">{result}</div>}
    </div>
  );
}
