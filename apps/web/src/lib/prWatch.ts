/**
 * New-PR notifications for the repositories in settings.notifyRepos ("core repositories").
 *
 * Every few minutes, lists the newest open PRs of each watched repository (conditional
 * requests, so an unchanged list costs no rate limit) and notifies about PRs with a number
 * above the highest one seen before. The first check of a repository only records where it
 * stands, so turning a repository on doesn't announce its existing PRs. Seen numbers are kept
 * per device: each device notifies on its own.
 */
import { toSnapshot, type RawPull } from "@nonlinear/core";
import { useApp } from "./store";
import { githubApi, storeSnapshots } from "./github";
import { notify } from "./notify";

const SEEN_KEY = "nonlinear.prWatch.v1";
const INTERVAL_MS = 3 * 60_000;

function loadSeen(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

function saveSeen(seen: Record<string, number>): void {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
  } catch { /* storage unavailable: worst case a PR is announced twice */ }
}

/** PRs to announce: numbers above `last`, not opened by `me`. Exported for tests. */
export function newPulls(pulls: Pick<RawPull, "number" | "user">[], last: number | undefined, me: string | null): number[] {
  if (last === undefined) return [];
  const mine = me?.toLowerCase();
  return pulls.filter((p) => p.number > last && p.user?.login?.toLowerCase() !== mine).map((p) => p.number).sort((a, b) => a - b);
}

let running = false;

export async function checkWatchedRepos(): Promise<void> {
  const st = useApp.getState();
  const s = st.settings_();
  const repos = s.notifyRepos ?? [];
  if (running || !repos.length || !st.online) return;
  running = true;
  try {
    const c = await githubApi();
    const seen = loadSeen();
    for (const repoKey of repos) {
      const [owner, repo] = repoKey.split("/") as [string, string];
      let pulls: RawPull[];
      try {
        pulls = await c.request<RawPull[]>("GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&sort=created&direction=desc&per_page=20`);
      } catch {
        continue; // offline, rate-limited or no access: try again next time
      }
      const last = seen[repoKey];
      const fresh = newPulls(pulls, last, s.me);
      const highest = Math.max(last ?? 0, ...pulls.map((p) => p.number));
      seen[repoKey] = highest;
      if (!fresh.length) continue;
      const byNumber = new Map(pulls.map((p) => [p.number, p]));
      const known = useApp.getState().prs;
      const snaps = fresh.map((n) => toSnapshot(byNumber.get(n)!)).filter((snap) => !known[snap.key]);
      if (snaps.length) storeSnapshots(snaps);
      if (fresh.length > 3) {
        void notify(`${fresh.length} new pull requests in ${repoKey}`, fresh.map((n) => `#${n} ${byNumber.get(n)!.title}`).slice(0, 5).join("\n"), () => (location.hash = "#/inbox"));
        continue;
      }
      for (const n of fresh) {
        const p = byNumber.get(n)!;
        void notify(`New PR in ${repoKey}${p.draft ? " (draft)" : ""}`, `#${n} ${p.title}\nby ${p.user?.login ?? "unknown"}`, () => (location.hash = `#/pr/${owner}/${repo}/${n}`));
      }
    }
    // Forget repositories that are no longer watched, so re-adding one starts quietly again.
    for (const k of Object.keys(seen)) if (!repos.includes(k)) delete seen[k];
    saveSeen(seen);
  } finally {
    running = false;
  }
}

export function startPRWatch(): () => void {
  const first = setTimeout(() => void checkWatchedRepos(), 15_000);
  const timer = setInterval(() => void checkWatchedRepos(), INTERVAL_MS);
  // Changing the watched list checks right away (records a starting point for new repositories).
  let prev = useApp.getState().settings_().notifyRepos;
  const unsub = useApp.subscribe((state) => {
    const next = state.settings_().notifyRepos;
    if (next !== prev) {
      prev = next;
      void checkWatchedRepos();
    }
  });
  return () => {
    clearTimeout(first);
    clearInterval(timer);
    unsub();
  };
}
