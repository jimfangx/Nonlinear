import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { parsePRKey, newId, type FeatureCard, type RawIssueComment, type RawReviewComment } from "@nonlinear/core";
import { useApp } from "../lib/store";
import { cachedCapabilities, ensurePR, enrichPR, githubApi, guardedWrite, updatePRFields, describeError, deferredNotice, WriteBlocked, type PRFieldsPatch } from "../lib/github";
import { renderMarkdown } from "../lib/markdown";
import { copyText } from "../lib/clipboard";
import { ChainPanel } from "../components/ChainPanel";
import { CIChip, ReviewChip, PRStateChip, timeAgo, Modal } from "../components/ui";

/** In-app PR details with GitHub-equivalent metadata and permitted edits (§2.1). */
export function PRDetail({ prKey }: { prKey: string }) {
  const pr = useApp((s) => s.prs[prKey]);
  const linkedCards = useApp((s) => s.cards);
  const linked = Object.values(linkedCards).filter((card) => !card.deleted && card.prs.includes(prKey));
  const toast = useApp((s) => s.toast);
  const online = useApp((s) => s.online);
  const [editing, setEditing] = useState(false);
  const [linkCard, setLinkCard] = useState(false);
  const r = parsePRKey(prKey);
  const repoKey = r ? `${r.owner}/${r.repo}`.toLowerCase() : "";
  const [loading, setLoading] = useState(false);
  const caps = cachedCapabilities(repoKey);

  useEffect(() => {
    if (!r || !online || pr) return;
    let cancelled = false;
    setLoading(true);
    void ensurePR(prKey).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [prKey, online, !!pr]);

  useEffect(() => {
    if (!pr || !online || (pr.reviewDecision !== "unknown" && pr.ci !== "unknown")) return;
    const timer = window.setTimeout(() => void enrichPR(prKey).catch(() => undefined), 450);
    return () => window.clearTimeout(timer);
  }, [prKey, online, !!pr]);

  if (!pr) return <div className="empty">{loading ? "Loading PR…" : "Pull request unavailable."}</div>;
  return (
    <div className="pad col" style={{ gap: 12 }}>
      <div>
        <div className="row small faint">
          <button
            type="button"
            title="Copy GitHub link"
            className="copy-link"
            onClick={() => void copyText(pr.url).then((ok) => toast(ok ? "info" : "error", ok ? `Copied ${pr.url}` : "Could not copy the GitHub link."))}
          >
            {pr.owner}/{pr.repo}#{pr.number}
          </button>
          <span>·</span>
          <span>
            {pr.headRef} → {pr.baseRef}
          </span>
          <span className="spacer" />
          <span>fetched {timeAgo(pr.fetchedAt)}</span>
        </div>
        <h1 className="h1">{pr.title}</h1>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <PRStateChip pr={pr} />
          <ReviewChip d={pr.reviewDecision} />
          <CIChip ci={pr.ci} />
          <span className={`chip ${pr.mergeable === false ? "err" : pr.mergeable ? "ok" : ""}`}>{pr.mergeable === null ? "mergeability ?" : pr.mergeable ? "mergeable" : "conflicts"}</span>
          <span className="chip">
            +{pr.additions} −{pr.deletions} · {pr.changedFiles} files
          </span>
          {pr.milestone && <span className="chip info">⚑ {pr.milestone}</span>}
        </div>
      </div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <Link className="btn primary" to={`/review/${pr.owner}/${pr.repo}/${pr.number}`}>
          Open in Review
        </Link>
        <a className="btn" href={pr.url} target="_blank" rel="noreferrer">
          Open on GitHub ↗
        </a>
        <button className="btn" onClick={() => setLinkCard(true)}>
          {linked.length ? `▦ Linked to ${linked.length === 1 ? linked[0]!.title : linked.length + " cards"}` : "▦ Link to card"}
        </button>
        <span className="spacer" />
        <span className="small faint" title="Your capabilities on this repository">
          {[...caps].map((c) => c.replace("can-", "can ").replace("-", " ")).join(" · ")}
        </span>
      </div>

      <section className="panel pad">
        <ChainPanel pr={prKey} />
      </section>
      <RecentActivity prKey={prKey} />

      <PRMetaFields prKey={prKey} />

      <section>
        <div className="row">
          <h3 className="h3 grow">Description</h3>
          {caps.has("can-edit-metadata") ? (
            <button className="btn sm" onClick={() => setEditing(true)}>
              Edit
            </button>
          ) : (
            <span className="faint small">Read only</span>
          )}
        </div>
        <div className="md panel pad" dangerouslySetInnerHTML={{ __html: renderMarkdown(pr.body) || "<em>No description</em>" }} />
      </section>

      {editing && (
        <EditModal
          kind="body"
          prKey={prKey}
          onClose={() => setEditing(false)}
          onSave={async (v) => {
            if (await saveFields(prKey, { body: v }, toast)) setEditing(false);
          }}
        />
      )}
      <PRComments key={prKey} owner={pr.owner} repo={pr.repo} number={pr.number} />
      {linkCard && <LinkCardModal prKey={prKey} onClose={() => setLinkCard(false)} />}
    </div>
  );
}

type DetailComment = RawIssueComment | RawReviewComment;
const commentCache = new Map<string, { time: number; request: Promise<DetailComment[]> }>();

function PRComments({ owner, repo, number }: { owner: string; repo: string; number: number }) {
  const online = useApp((s) => s.online);
  const apiBase = useApp((s) => s.settings_().apiBase);
  const [comments, setComments] = useState<DetailComment[]>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    const key = `${apiBase}:${owner}/${repo}#${number}`;
    let cache = commentCache.get(key);
    if (online && (!cache || Date.now() - cache.time > 5 * 60_000)) {
      const request = githubApi().then((api) => Promise.all([
        api.listIssueComments(owner, repo, number),
        api.listReviewComments(owner, repo, number),
      ])).then((items) => items.flat().sort((a, b) => a.created_at.localeCompare(b.created_at)));
      cache = { time: Date.now(), request };
      commentCache.set(key, cache);
      void request.catch(() => { if (commentCache.get(key)?.request === request) commentCache.delete(key); });
    }
    void cache?.request.then((items) => { if (active) { setComments(items); setError(false); } }, () => { if (active) setError(true); });
    return () => { active = false; };
  }, [apiBase, owner, repo, number, online]);
  return <section className="col" aria-label="GitHub comments">
    <h3 className="h3">Comments {comments?.length ? `(${comments.length})` : ""}</h3>
    {comments?.map((comment) => <article className="panel pad" key={comment.html_url + comment.id}>
      <div className="row small">
        <b>{comment.user?.login ?? "Deleted user"}</b>
        {"path" in comment && <span className="mono ellipsis">{comment.path}{comment.line ? `:${comment.line}` : ""}</span>}
        <a className="faint" href={comment.html_url} target="_blank" rel="noreferrer">{timeAgo(comment.created_at)}</a>
      </div>
      <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(comment.body) }} />
    </article>)}
    {!comments?.length && <div className="faint small">{comments ? "No GitHub comments." : !online ? "Comments are unavailable offline." : error ? "Could not load GitHub comments." : "Loading comments…"}</div>}
    <CommentComposer prKey={`${owner}/${repo}#${number}`.toLowerCase()} owner={owner} repo={repo} number={number}
      onPosted={(c) => {
        if (!c) return; // staged or queued: nothing is on GitHub yet
        // Show GitHub's reply directly; listing again right away can still miss the new comment.
        const next = [...(comments ?? []), c];
        setComments(next);
        commentCache.set(`${apiBase}:${owner}/${repo}#${number}`, { time: Date.now(), request: Promise.resolve(next) });
      }} />
  </section>;
}

/** Post a PR conversation comment (staged in safe mode, queued offline). ⌘/Ctrl+Enter posts. */
function CommentComposer({ prKey, owner, repo, number, onPosted }: { prKey: string; owner: string; repo: string; number: number; onPosted: (c: RawIssueComment | null) => void }) {
  const toast = useApp((s) => s.toast);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const canReview = cachedCapabilities(`${owner}/${repo}`.toLowerCase()).has("can-review");
  const post = async () => {
    const body = text.trim();
    if (!body || busy || !canReview) return;
    setBusy(true);
    try {
      const res = await guardedWrite(prKey, "can-review", "comment", { body }, async () => (await githubApi()).createIssueComment(owner, repo, number, body));
      const notice = deferredNotice(res, "Comment");
      toast(notice ? "warn" : "success", notice ?? "Comment posted to GitHub");
      setText("");
      onPosted(notice ? null : res as RawIssueComment);
    } catch (e) {
      toast("error", e instanceof WriteBlocked ? e.message : describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="panel pad col" style={{ gap: 6 }}>
      <textarea className="input" aria-label="Comment on this PR" rows={Math.min(10, Math.max(3, text.split("\n").length + 1))}
        placeholder={canReview ? "Comment on GitHub (visible to everyone)…" : "Sign in with write consent to comment"}
        value={text} disabled={!canReview || busy} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); void post(); }
          // Escape leaves the box instead of closing the pane (and losing the text).
          else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); e.currentTarget.blur(); }
        }} />
      <div className="row">
        <span className="faint small grow">Posts a public comment on the PR. ⌘↵ to send.</span>
        <button className="btn primary sm" disabled={!text.trim() || !canReview || busy} onClick={() => void post()}>{busy ? "Posting…" : "Comment"}</button>
      </div>
    </div>
  );
}

function split(v: string): string[] {
  return v.split(/[,\n\s]/).map((s) => s.trim().replace(/^@/, "")).filter(Boolean);
}

/** Write `patch` to GitHub (or stage/queue it) and toast the outcome. Returns true when the editor can close. */
async function saveFields(prKey: string, patch: PRFieldsPatch, toast: (kind: "success" | "warn" | "error", msg: string) => void): Promise<boolean> {
  try {
    const notice = deferredNotice(await updatePRFields(prKey, patch));
    toast(notice ? "warn" : "success", notice ?? "Updated on GitHub");
    return true;
  } catch (e) {
    toast("error", e instanceof WriteBlocked ? e.message : describeError(e));
    return false;
  }
}

type ListField = "labels" | "reviewers" | "assignees";

/**
 * GitHub's PR sidebar: author, reviewers, assignees, labels, milestone and dates, with the edits
 * the user's permissions allow. `stacked` lays the fields out one per row (for a narrow column).
 */
export function PRMetaFields({ prKey, stacked = false }: { prKey: string; stacked?: boolean }) {
  const pr = useApp((s) => s.prs[prKey]);
  const toast = useApp((s) => s.toast);
  const [editing, setEditing] = useState<ListField | null>(null);
  const [milestoneOpen, setMilestoneOpen] = useState(false);
  if (!pr) return null;
  const caps = cachedCapabilities(`${pr.owner}/${pr.repo}`.toLowerCase());
  const canEdit = caps.has("can-edit-metadata");
  const edit = (f: ListField) => (canEdit ? () => setEditing(f) : undefined);
  const people = (names: string[]) => names.length ? names.map((n) => <span key={n} className="chip" style={{ marginRight: 4, marginBottom: 2 }}>@{n}</span>) : "—";
  const reviewers = [
    ...pr.reviews.map((x) => ({ who: x.user, state: x.state.toLowerCase().replace("_", " ") })),
    ...pr.requestedReviewers.filter((u) => !pr.reviews.some((x) => x.user === u)).map((u) => ({ who: u, state: "requested" })),
    ...pr.requestedTeams.map((t) => ({ who: t, state: "team" })),
  ];
  const stateClass = (s: string) => s === "approved" ? "ok" : s === "changes requested" ? "err" : s === "requested" || s === "team" ? "" : "info";
  const exact = (iso: string) => new Date(iso).toLocaleString();
  return (
    <section className={stacked ? "col pr-meta stacked" : "row pr-meta"} style={stacked ? { gap: 10 } : { alignItems: "flex-start", gap: 16, flexWrap: "wrap" }} aria-label="PR details">
      <Field label="Author">@{pr.author}</Field>
      <Field label="Reviewers" onEdit={edit("reviewers")}>
        {reviewers.length ? reviewers.map((x) => <span key={x.who} className={`chip ${stateClass(x.state)}`} style={{ marginRight: 4, marginBottom: 2 }} title={x.state}>{x.state === "team" ? x.who : `@${x.who}`} · {x.state}</span>) : "—"}
      </Field>
      <Field label="Assignees" onEdit={edit("assignees")}>{people(pr.assignees)}</Field>
      <Field label="Labels" onEdit={edit("labels")}>
        {pr.labels.length ? pr.labels.map((l) => <span key={l} className="chip" style={{ marginRight: 4, marginBottom: 2 }}>{l}</span>) : "—"}
      </Field>
      <Field label="Milestone" onEdit={canEdit ? () => setMilestoneOpen(true) : undefined}>
        {pr.milestone ? <span className="chip info">⚑ {pr.milestone}</span> : "—"}
      </Field>
      <Field label="Opened"><span title={exact(pr.createdAt)}>{timeAgo(pr.createdAt)}</span></Field>
      <Field label="Last updated"><span title={exact(pr.updatedAt)}>{timeAgo(pr.updatedAt)}</span></Field>
      {editing && (
        <EditModal
          kind={editing}
          prKey={prKey}
          onClose={() => setEditing(null)}
          onSave={async (v) => {
            const names = [...new Set(split(v))];
            let patch: PRFieldsPatch;
            if (editing === "labels") patch = { labels: v.split(/[,\n]/).map((x) => x.trim()).filter(Boolean) };
            else if (editing === "assignees") patch = { assignees: names };
            else {
              const lower = (xs: string[]) => xs.map((x) => x.toLowerCase());
              patch = {
                reviewers: names.filter((n) => !lower(pr.requestedReviewers).includes(n.toLowerCase())),
                removeReviewers: pr.requestedReviewers.filter((n) => !lower(names).includes(n.toLowerCase())),
              };
            }
            if (await saveFields(prKey, patch, toast)) setEditing(null);
          }}
        />
      )}
      {milestoneOpen && <MilestoneModal owner={pr.owner} repo={pr.repo} itemKey={prKey} current={pr.milestone} onClose={() => setMilestoneOpen(false)}
        onPick={async (milestone) => deferredNotice(await updatePRFields(prKey, { milestone }), "Milestone")} />}
    </section>
  );
}

function Field({ label, children, onEdit }: { label: string; children: React.ReactNode; onEdit?: () => void }) {
  return (
    <div style={{ minWidth: 140, maxWidth: 360 }}>
      <h3 className="h3 row" style={{ marginBottom: 2 }}>
        {label}
        {onEdit && (
          <button className="btn ghost sm" onClick={onEdit} aria-label={`Edit ${label}`}>
            ✎
          </button>
        )}
      </h3>
      <div className="small">{children}</div>
    </div>
  );
}

const EDIT_HINT: Record<ListField, string> = {
  labels: "Comma separated label names. Labels that don't exist yet are created by GitHub.",
  reviewers: "GitHub usernames, comma or space separated. Removing a name withdraws the review request; reviews already submitted stay.",
  assignees: "GitHub usernames, comma or space separated. GitHub skips people who can't be assigned in this repository.",
};

function EditModal({ kind, prKey, onClose, onSave }: { kind: "body" | ListField; prKey: string; onClose: () => void; onSave: (v: string) => Promise<void> }) {
  const pr = useApp((s) => s.prs[prKey])!;
  const init = kind === "body" ? pr.body ?? "" : kind === "labels" ? pr.labels.join(", ") : kind === "assignees" ? pr.assignees.join(", ") : pr.requestedReviewers.join(", ");
  const [v, setV] = useState(init);
  const [busy, setBusy] = useState(false);
  const [labelOptions, setLabelOptions] = useState<string[]>([]);
  useEffect(() => {
    if (kind !== "labels") return;
    let live = true;
    void githubApi().then((api) => api.labels(pr.owner, pr.repo)).then((ls) => live && setLabelOptions(ls.map((l) => l.name)), () => undefined);
    return () => { live = false; };
  }, [kind, pr.owner, pr.repo]);
  const current = v.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  const toggleLabel = (name: string) => setV((current.includes(name) ? current.filter((x) => x !== name) : [...current, name]).join(", "));
  const save = async () => {
    setBusy(true);
    await onSave(v);
    setBusy(false);
  };
  const title = kind === "body" ? "description" : kind;
  return (
    <Modal
      title={`Edit ${title} — ${prKey}`}
      onClose={onClose}
      wide={kind === "body"}
      footer={
        <>
          <span className="faint small grow">Writes go through the GitHub API after a fresh permission check; concurrent edits are detected.</span>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || v === init} onClick={() => void save()}>
            {busy ? "Saving…" : "Save to GitHub"}
          </button>
        </>
      }
    >
      {kind === "body" ? (
        <textarea aria-label={`Edit ${kind}`} className="input mono" style={{ width: "100%", minHeight: 320 }} value={v} onChange={(e) => setV(e.target.value)} />
      ) : (
        <div className="col" style={{ gap: 8 }}>
          <input aria-label={`Edit ${kind}`} className="input" style={{ width: "100%" }} value={v} autoFocus onChange={(e) => setV(e.target.value)} placeholder="comma separated"
            onKeyDown={(e) => { if (e.key === "Enter" && v !== init && !busy) { e.preventDefault(); void save(); } }} />
          <span className="faint small">{EDIT_HINT[kind]}</span>
          {kind === "labels" && labelOptions.length > 0 && (
            <div className="row" style={{ flexWrap: "wrap", gap: 4 }} aria-label="Repository labels">
              {labelOptions.map((l) => (
                <button key={l} type="button" className={`chip ${current.includes(l) ? "info" : ""}`} style={{ cursor: "pointer" }} aria-pressed={current.includes(l)} onClick={() => toggleLabel(l)}>
                  {current.includes(l) ? "✓ " : ""}{l}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

/** Pick an open milestone of `owner/repo` (or clear it); `onPick` performs the write. */
export function MilestoneModal({ owner, repo, itemKey, current, onPick, onClose }: { owner: string; repo: string; itemKey: string; current: string | null; onPick: (number: number | null) => Promise<string | null>; onClose: () => void }) {
  const toast = useApp((s) => s.toast);
  const [options, setOptions] = useState<{ number: number; title: string }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void githubApi().then((api) => api.milestones(owner, repo)).then((m) => live && setOptions(m), (e) => live && setError(describeError(e)));
    return () => { live = false; };
  }, [owner, repo]);
  const pick = async (number: number | null) => {
    setBusy(true);
    try {
      const notice = await onPick(number);
      toast(notice ? "warn" : "success", notice ?? (number === null ? "Milestone cleared" : "Milestone set on GitHub"));
      onClose();
    } catch (e) {
      // Keep the picker open with the reason, so a failure can't pass as a quick toast.
      const msg = e instanceof WriteBlocked ? e.message : describeError(e);
      setError(msg);
      toast("error", msg);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={`Milestone — ${itemKey}`} onClose={onClose}>
      <div className="col" aria-label="Milestones">
        {error && <div className="banner err small" role="alert">{error}</div>}
        {!options && !error && <div className="faint small">Loading milestones…</div>}
        {options?.length === 0 && <div className="faint small">{owner}/{repo} has no open milestones.</div>}
        {options?.map((m) => (
          <button key={m.number} aria-pressed={current === m.title} disabled={busy} className={`btn ${current === m.title ? "primary" : ""}`} style={{ justifyContent: "flex-start" }} onClick={() => void pick(m.number)}>
            ⚑ {m.title}
          </button>
        ))}
        {current && <button className="btn ghost" disabled={busy} onClick={() => void pick(null)}>Clear milestone</button>}
      </div>
    </Modal>
  );
}

function LinkCardModal({ prKey, onClose }: { prKey: string; onClose: () => void }) {
  const cards = useApp((s) => s.cards);
  const put = useApp((s) => s.put);
  const pr = useApp((s) => s.prs[prKey]);
  const [title, setTitle] = useState(pr?.title ?? "");
  return (
    <Modal title="Link PR to a feature card" onClose={onClose}>
      <div className="col">
        {Object.values(cards).filter((c) => !c.deleted).map((c) => (
          <label key={c.id} className="row">
            <input
              type="checkbox"
              checked={c.prs.includes(prKey)}
              onChange={(e) => put("cards", c.id, { ...c, prs: e.target.checked ? [...c.prs, prKey] : c.prs.filter((p) => p !== prKey), updatedAt: Date.now() })}
            />
            {c.title}
          </label>
        ))}
        <div className="row">
          <input aria-label="New card title" className="input grow" value={title} onChange={(e) => setTitle(e.target.value)} />
          <button
            className="btn"
            onClick={() => {
              const id = newId("card");
              const repo = pr ? `${pr.owner}/${pr.repo}`.toLowerCase() : "";
              const c: FeatureCard = { id, title, description: "", repos: repo ? [repo] : [], releases: [], prs: [prKey], chains: [], links: [], checklist: [], dependsOn: [], notes: "", createdAt: Date.now(), updatedAt: Date.now() };
              put("cards", id, c);
            }}
          >
            + New card
          </button>
        </div>
      </div>
    </Modal>
  );
}

function RecentActivity({ prKey }: { prKey: string }) {
  const events = useApp((s) => s.prEvents[prKey]);
  if (!events?.length) return null;
  return (
    <section className="panel pad small">
      <h3 className="h3">Recent activity</h3>
      {events.slice(0, 8).map((e, i) => {
        const when = e.happenedAt;
        const title = when
          ? `${e.approx ? "Around" : "At"} ${new Date(when).toLocaleString()} on GitHub${e.approx ? " (GitHub's last update to this PR)" : ""}. Nonlinear noticed it ${timeAgo(e.at)}.`
          : `Nonlinear noticed this ${new Date(e.at).toLocaleString()}; GitHub didn't say exactly when it happened.`;
        return (
          <div key={i} className="row">
            <span className="faint" style={{ width: 92, flex: "none" }} title={title}>
              {when ? `${e.approx ? "~" : ""}${timeAgo(when)}` : `seen ${timeAgo(e.at)}`}
            </span>
            <span>{e.text}</span>
          </div>
        );
      })}
      <div className="faint small" style={{ marginTop: 4 }}>Changes Nonlinear noticed between refreshes. “~” means approximate: GitHub only reports when the PR was last updated.</div>
    </section>
  );
}
