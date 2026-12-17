// End-to-end journeys (design §13) against the mock GitHub API.
// Prereqs: built web app served (vite preview :4173) and `node scripts/mock-github.mjs 4010`.
// Usage: node scripts/e2e.mjs [appUrl] [mockUrl]
import { chromium } from "playwright-core";
import { createMockInboxView } from "./mock-inbox.mjs";

const APP = process.argv[2] ?? "http://localhost:4173";
const MOCK = process.argv[3] ?? "http://localhost:4010";
const SHOTS = process.env.SHOTS ?? "/tmp";
const browser = await chromium.launch({ executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const shot = (n) => page.screenshot({ path: `${SHOTS}/e2e-${n}.png` });
const step = async (name, fn) => {
  try {
    await fn();
  } catch (e) {
    check(name, false, e.message.split("\n")[0]);
    await shot(`fail-${name.replace(/\W+/g, "-")}`);
  }
};

// ---- Setup: point at mock, sign in with a token (journey A / F) ----
await step("setup", async () => {
  await page.goto(`${APP}/#/settings`);
  await page.getByLabel("GitHub API base").fill(MOCK);
  await page.getByPlaceholder("github_pat_…").fill("mock-token");
  await page.getByRole("button", { name: "Save token" }).click();
  await page.getByText("@maintainer").first().waitFor({ timeout: 10000 });
  check("A: sign in with token, no org App install", true);
});

// ---- Journey A: cross-org inbox ----
await step("A inbox", async () => {
  await page.goto(`${APP}/#/inbox`);
  await createMockInboxView(page);
  await page.getByText("Bump BOOM for iteration 95").first().waitFor({ timeout: 15000 });
  await page.getByRole("tab", { name: /Needs my review/ }).click();
  const needs = await page.locator(".list-row").allTextContents();
  check("A: 'Needs my review' contains chipyard#789", needs.some((t) => t.includes("Bump BOOM")), `${needs.length} rows`);
  await page.getByRole("tab", { name: /My drafts/ }).click();
  check("A: 'My drafts' contains #790", (await page.locator(".list-row").allTextContents()).some((t) => t.includes("Pixi")));
  await page.getByRole("tab", { name: /All open/ }).click();
  const all = await page.locator(".list-row").allTextContents();
  check("A: cross-org PRs listed (chipyard + riscv-boom)", all.some((t) => t.includes("riscv-boom/riscv-boom#123")) && all.some((t) => t.includes("ucb-bar/chipyard#789")));
  await page.locator(".list-row", { hasText: "riscv-boom/riscv-boom#123" }).click();
  await page.waitForTimeout(500);
  const editBtns = await page.getByRole("button", { name: "Edit", exact: true }).count();
  check("A: read-only upstream PR shows no enabled write actions", editBtns === 0, `edit buttons=${editBtns}`);
  await shot("A-inbox");
});

// ---- Journey B: chain detection + managed block write ----
await step("B chain", async () => {
  await page.locator(".list-row", { hasText: "ucb-bar/chipyard#789" }).click();
  await page.getByText(/Chain · 2 PRs/).waitFor({ timeout: 10000 });
  check("B: Depends-On detected (BOOM#123 → Chipyard#789)", true);
  await page.locator(".list-row", { hasText: "riscv-boom/riscv-boom#123" }).click();
  await page.getByText(/Chain · 2 PRs/).waitFor({ timeout: 5000 });
  check("B: same chain panel on upstream member", true);
  // Add prerequisite to the writable draft PR #790 and write the managed block.
  await page.getByRole("tab", { name: /All open/ }).click();
  await page.locator(".list-row", { hasText: "ucb-bar/chipyard#790" }).click();
  await page.getByRole("button", { name: "+ Prerequisite" }).click();
  await page.getByPlaceholder(/owner\/repo#123/).fill("ucb-bar/chipyard#789");
  await page.getByRole("button", { name: "Preview" }).click();
  // The new prerequisite arrives at the bottom (with its own chain, as a group); existing order is untouched.
  const dlg = page.locator("[role=dialog]").first();
  await dlg.getByText(/is still below chipyard#790/).waitFor({ timeout: 5000 });
  const rows = await dlg.locator(".panel .mono, .panel b").allTextContents();
  check("B: new prerequisite added at the bottom", rows.findIndex((t) => t.includes("chipyard#790")) < rows.findIndex((t) => t.includes("chipyard#789")), rows.join(" | "));
  await dlg.getByRole("button", { name: "Move group up" }).click();
  check("B: moving it above clears the warning", (await dlg.getByText(/is still below/).count()) === 0);
  await page.getByText("will update").first().waitFor({ timeout: 5000 });
  await shot("B-preview");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText(/Updated managed block in ucb-bar\/chipyard#790/).waitFor({ timeout: 10000 });
  const body = await (await fetch(`${MOCK}/repos/ucb-bar/chipyard/pulls/790`)).json();
  check("B: managed block written to writable PR", /<!-- nonlinear:chain:start v1 id=chain_\w+ -->\nDo Not Delete, PR Stack managed by \[Nonlinear\]\(https:\/\/nonlinear\.cx\/\)\nDepends-On: https:\/\/github.com\/ucb-bar\/chipyard\/pull\/789/.test(body.body), body.body.replace(/\n/g, "⏎").slice(0, 160));
  await page.getByText(/Chain · 3 PRs/).waitFor({ timeout: 5000 });
  check("B: chain grows to 3 members", true);
});

// ---- Journey D: review interruption & revision-aware progress ----
await step("D review", async () => {
  await page.goto(`${APP}/#/pr/ucb-bar/chipyard/789/files`);
  await page.locator(".rail").waitFor({ timeout: 10000 });
  const nos = page.locator(".dl .no");
  await nos.nth(1).click();
  await nos.nth(3).click({ modifiers: ["Shift"] });
  await page.keyboard.press("x");
  const rail = page.locator(".rail");
  await rail.focus();
  await page.keyboard.press("End");
  await page.waitForTimeout(200);
  check("D: frontier at end but flagged hole keeps file incomplete", (await page.locator(".toolbar .chip", { hasText: "incomplete" }).count()) > 0);
  // private note
  await nos.nth(5).click();
  await page.getByRole("button", { name: "✎ Private note" }).click();
  await page.getByRole("textbox", { name: "Private note" }).fill("Confirm this default matches the release config");
  await page.getByRole("button", { name: "Save note" }).click();
  // draft GitHub comment
  await nos.nth(6).click();
  await page.keyboard.press("c");
  await page.getByRole("textbox", { name: "Draft GitHub comment" }).fill("Could this filter drop a valid update?");
  await page.getByRole("button", { name: "Save draft" }).click();
  check("D: selected review ranges render notes and drafts inline", await page.locator(".diff-annotation details").count() === 2);
  await page.keyboard.press("Escape");
  check("D: Escape clears the selected range", await page.locator(".dl.sel").count() === 0);
  await shot("D-review");
  // Offline reopen: progress survives
  await ctx.setOffline(true);
  await page.reload();
  await page.locator(".rail").waitFor({ timeout: 10000 });
  const fr = await page.locator(".rail").getAttribute("aria-valuenow");
  check("D: progress + note survive offline reopen", Number(fr) > 0 && (await page.getByText("Confirm this default").count()) > 0, `frontier=${fr}`);
  await ctx.setOffline(false);
  // Submit review: the draft comment goes to GitHub; the private note does not.
  await page.getByRole("button", { name: /Submit review \(1\)/ }).click();
  await page.locator(".modal textarea").fill("Mostly fine");
  await page.getByRole("button", { name: "Submit to GitHub" }).click();
  await page.getByText("Review submitted to GitHub").waitFor({ timeout: 10000 });
  const revs = await (await fetch(`${MOCK}/repos/ucb-bar/chipyard/pulls/789/comments`)).json();
  check("D: GitHub comment posted; private note not posted", revs.some((c) => c.body.includes("drop a valid update")) && !JSON.stringify(revs).includes("matches the release config"));
  // New commit modifies one reviewed hunk
  await page.locator(".rail").focus();
  await page.keyboard.press("End");
  await page.locator(".dl.flagged").first().waitFor();
  await page.locator(".dl .no").nth(1).click();
  await page.locator(".dl .no").nth(3).click({ modifiers: ["Shift"] });
  await page.locator(".selection-bar").getByRole("button", { name: "Mark reviewed" }).click();
  await page.waitForTimeout(200);
  const before = await page.locator(".toolbar .chip", { hasText: /complete/ }).first().textContent();
  await fetch(`${MOCK}/_push/${encodeURIComponent("ucb-bar/chipyard#789")}`, { method: "POST" });
  await page.getByRole("button", { name: "↻" }).click();
  await page.getByText(/New commits since your last review/).waitFor({ timeout: 10000 });
  const stale = await page.locator(".dl.stale").count();
  const reviewed = await page.locator(".dl.reviewed").count();
  check("D: changed hunk marked for re-review, unchanged work preserved", stale > 0 && reviewed > 0, `before='${before}', stale rows=${stale}, reviewed rows=${reviewed}`);
  await shot("D-remap");
});

// ---- Semantic expansion via tree-sitter (§5.4) ----
await step("semantic", async () => {
  await page.goto(`${APP}/#/pr/ucb-bar/chipyard/789/files`);
  await page.locator(".dl.hunk").nth(1).waitFor({ timeout: 10000 });
  await page.locator(".dl.hunk").nth(1).getByTitle("Expand to enclosing block").click();
  const row = page.locator('.dl[title^="Expanded (tree-sitter: class definition"]');
  await row.first().waitFor({ timeout: 15000 });
  check("§5.4: expand-up uses tree-sitter boundary (enclosing class)", (await row.count()) === 1);
  await page.getByRole("button", { name: "⛶ Inspect" }).click();
  await page.getByLabel("Symbols").getByText(/def selectOldest/).click();
  await page.getByText(/class IssueUnit.*›.*def selectOldest/).waitFor({ timeout: 10000 });
  check("§5.4: inspector shows exact SHA, outline and breadcrumbs", (await page.locator(".chip.mono", { hasText: "@c0ff" }).count()) > 0);
  await page.getByPlaceholder(/Split with/).fill("generators/chipyard/src/main/scala/config/BoomConfigs.scala");
  await page.getByPlaceholder(/Split with/).press("Enter");
  await page.waitForTimeout(800);
  check("§5.4: inspector split shows two panes with repo+SHA headers", (await page.locator(".chip.mono", { hasText: "@" }).count()) >= 2);
  await shot("inspector");
  await page.getByRole("button", { name: "Close" }).last().click();
  await shot("semantic");
});

// ---- Submodule expansion (§5.1) ----
await step("submodule", async () => {
  await page.locator(".tree-row", { has: page.locator(".chip", { hasText: "sub" }) }).first().click();
  await page.getByRole("button", { name: "Expand submodule change" }).click();
  await page.getByText(/provisional/).waitFor({ timeout: 10000 });
  check("§5.1: gitlink expands to nested diff, provisional pin labelled", true);
  await shot("submodule");
});

// ---- §2.4: upstream squash merge → proposed gitlink update (journey B tail) ----
await step("B reconcile", async () => {
  await fetch(`${MOCK}/_merge/${encodeURIComponent("riscv-boom/riscv-boom#123")}`, { method: "POST" });
  await page.goto(`${APP}/#/pr/riscv-boom/riscv-boom/123/overview`);
  await page.getByRole("button", { name: "↻" }).click();
  await page.locator(".chip", { hasText: "Merged" }).first().waitFor({ timeout: 10000 });
  await page.goto(`${APP}/#/pr/ucb-bar/chipyard/789/files`);
  await page.locator(".tree-row", { has: page.locator(".chip", { hasText: "sub" }) }).first().click();
  await page.getByRole("button", { name: "Expand submodule change" }).click();
  await page.getByText(/merged \(squash\)/).waitFor({ timeout: 15000 });
  const verified = await page.locator(".chip", { hasText: "verified" }).count();
  check("B: squash merge detected; proposed gitlink verified by tree equality", verified > 0);
  await shot("B-reconcile");
});

// ---- Journey C: timeline + release pins + apply preview ----
await step("C timeline", async () => {
  await page.goto(`${APP}/#/releases`);
  await page.getByRole("button", { name: "+ New release" }).click();
  const release = page.getByRole("dialog", { name: "New release" });
  check("New releases have a blank name and repository", await release.getByLabel("Name", { exact: true }).inputValue() === "" && await release.getByLabel("Root repository").inputValue() === "");
  await release.getByLabel("Name", { exact: true }).fill("Chipyard vNext");
  await release.getByLabel("Root repository").fill("ucb-bar/chipyard");
  await page.getByRole("button", { name: "Create" }).click();
  await page.goto(`${APP}/#/timeline`);
  await page.getByRole("button", { name: "New timeline" }).click();
  const timeline = page.getByRole("dialog", { name: "New timeline view" });
  check("New timelines require an explicit repository", await timeline.getByLabel("Root repository").inputValue() === "" && await timeline.getByRole("button", { name: "Create" }).isDisabled());
  await timeline.getByLabel("Root repository").fill("ucb-bar/chipyard");
  await page.getByRole("button", { name: "Create" }).click();
  await page.locator(".tl-row", { hasText: "generators/boom" }).waitFor({ timeout: 15000 });
  await page.locator(".tl-row", { hasText: "generators/boom" }).getByText("PR #124").waitFor({ timeout: 15000 });
  check("§3.1: open upstream PR shown on the submodule row", true);
  await page.locator(".tl .tl-label").first().click();
  await page.keyboard.press("j");
  await page.locator(".tl-row.highlighted").first().waitFor();
  await page.keyboard.press("Escape");
  check("Timeline J selects a submodule and Escape clears it", (await page.locator(".tl-row.highlighted").count()) === 0);
  await page.getByLabel("Release to edit").selectOption({ index: 1 });
  const handle = page.getByRole("slider", { name: /Chipyard vNext pin for generators\/boom/ });
  await handle.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(300);
  const val = await handle.getAttribute("aria-valuetext");
  check("C: keyboard drag sets draft pin for one row only", /^b00b00/.test(val ?? ""), val ?? "");
  await shot("C-timeline");
  await page.goto(`${APP}/#/releases`);
  await page.locator(".list-row", { hasText: "Chipyard vNext" }).click();
  await page.getByRole("button", { name: "Apply planned pins…" }).click();
  await page.getByRole("button", { name: "Compute preview" }).click();
  await page.getByText(/gitlink changes across/).waitFor({ timeout: 10000 });
  check("C: apply preview shows gitlink old → new", (await page.getByText(/→ b00b00/).count()) > 0);
  await page.getByRole("button", { name: "Open draft PR…" }).click();
  await page.getByRole("button", { name: "Create branch + draft PR" }).click();
  await page.waitForTimeout(1500);
  const created = await (await fetch(`${MOCK}/repos/ucb-bar/chipyard/_created`)).json();
  check("C: explicit confirm → branch + draft PR (no silent push)", created.refs.length === 1 && created.pulls[0]?.draft === true, JSON.stringify(created.refs));
  await shot("C-apply");
});

// ---- Journey F: org restriction + offline intentions ----
await step("F permissions/offline", async () => {
  await page.goto(`${APP}/#/pr/riscv-boom/riscv-boom/123/conversation`);
  await page.waitForTimeout(1000);
  await ctx.setOffline(true);
  await page.locator("textarea").fill("Queued while offline");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.getByText(/queued/).first().waitFor({ timeout: 5000 });
  check("F: offline write becomes a pending intention", (await page.getByText(/1 pending/).count()) > 0);
  await ctx.setOffline(false);
  const before = await (await fetch(`${MOCK}/repos/riscv-boom/riscv-boom/issues/123/comments`)).json();
  check("F: intention not auto-posted when back online", before.length === 0);
});

await step("graph", async () => {
  await page.goto(`${APP}/#/graph/ucb-bar/chipyard`);
  await page.locator(".graph-row").first().waitFor({ timeout: 10000 });
  check("§7: git graph renders lanes", (await page.locator(".graph-row").count()) >= 6);
  const refs = page.getByRole("combobox", { name: "Add branch or tag" });
  await refs.selectOption("tag:v1.0.0");
  await page.getByRole("button", { name: "Remove tag v1.0.0" }).waitFor();
  check("Git Graph can add a tag as a comparison ref", true);
  await page.locator(".graph-row").first().click();
  const close = page.getByRole("button", { name: "Close commit details" });
  await close.focus();
  await page.keyboard.press("Escape");
  await close.waitFor({ state: "hidden" });
  check("Escape closes Git Graph commit details", true);
  await shot("graph");
});

// ---- Editing GitHub comments: drafts, posted comments, review summaries, safe-mode staged text ----
await step("comment editing", async () => {
  const api = (p) => fetch(`${MOCK}/repos/ucb-bar/chipyard${p}`).then((r) => r.json());
  /** Poll the mock until `ok(list)` holds (a save finishes shortly after the UI updates). */
  const until = async (p, ok) => { let list = []; for (let i = 0; i < 25 && !ok(list); i++) { list = await api(p); if (!ok(list)) await page.waitForTimeout(200); } return list; };
  await page.goto(`${APP}/#/pr/ucb-bar/chipyard/789/files`);
  await page.locator(".rail").waitFor({ timeout: 10000 });
  // Draft inline comment, edited before submitting.
  await page.locator(".dl .no").nth(2).click();
  await page.keyboard.press("c");
  await page.getByRole("textbox", { name: "Draft GitHub comment" }).fill("Typo in this lne");
  await page.getByRole("button", { name: "Save draft" }).click();
  await page.keyboard.press("Escape");
  await page.locator(".diff-annotation details", { hasText: "Typo in this lne" }).getByRole("button", { name: "Edit draft comment" }).click();
  await page.getByRole("textbox", { name: "Edit draft comment" }).fill("Typo in this lin");
  await page.keyboard.press("Meta+Enter");
  check("Edit: draft comment edited before submitting", (await page.locator(".diff-annotation details", { hasText: "Typo in this lin" }).count()) === 1);
  // Submit it with a summary (editing the draft once more in the submit dialog), then edit both on GitHub.
  await page.getByRole("button", { name: /Submit review \(1\)/ }).click();
  await page.locator(".modal").getByRole("button", { name: /Edit draft on/ }).click();
  await page.locator(".modal").getByRole("textbox", { name: "Edit draft comment" }).fill("Typo in this line");
  await page.locator(".modal").getByRole("button", { name: "Save", exact: true }).click();
  check("Edit: draft editable in the submit dialog", (await page.locator(".modal .panel", { hasText: "Typo in this line" }).count()) === 1);
  await page.locator(".modal textarea").first().fill("Two nits");
  await page.getByRole("button", { name: "Submit to GitHub" }).click();
  await page.getByText("Review submitted to GitHub").waitFor({ timeout: 10000 });
  await page.reload();
  await page.locator(".rail").waitFor({ timeout: 10000 });
  const posted = page.locator(".diff-annotation details", { hasText: "Typo in this line" });
  await posted.getByRole("button", { name: "Edit your GitHub comment" }).click();
  await page.getByRole("textbox", { name: "Edit your GitHub comment" }).fill("Typo in this line (fixed wording)");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("Comment updated on GitHub").first().waitFor({ timeout: 10000 });
  const inline = await until("/pulls/789/comments", (l) => l.some((c) => c.body === "Typo in this line (fixed wording)"));
  check("Edit: posted inline comment updated on GitHub", inline.some((c) => c.body === "Typo in this line (fixed wording)"));
  await page.goto(`${APP}/#/pr/ucb-bar/chipyard/789/conversation`);
  const summary = page.locator(".panel", { hasText: "Two nits" }).first();
  await summary.getByRole("button", { name: "Edit your review summary" }).click();
  await page.getByRole("textbox", { name: "Edit your review summary" }).fill("Two nits, otherwise good");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("Two nits, otherwise good").waitFor({ timeout: 10000 });
  const rvs = await until("/pulls/789/reviews", (l) => l.some((r) => r.body === "Two nits, otherwise good"));
  check("Edit: review summary updated on GitHub", rvs.some((r) => r.body === "Two nits, otherwise good"), JSON.stringify(rvs.map((r) => r.body)));
  // Conversation comment: post, then edit.
  await page.getByPlaceholder(/Comment on GitHub/).fill("Will merge after CI");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.getByText("Comment posted to GitHub").waitFor({ timeout: 10000 });
  await page.locator(".panel", { hasText: "Will merge after CI" }).first().getByRole("button", { name: "Edit your comment" }).click();
  await page.getByRole("textbox", { name: "Edit your comment" }).fill("Will merge after CI passes");
  await page.keyboard.press("Meta+Enter");
  await page.getByText("Will merge after CI passes").waitFor({ timeout: 10000 });
  const ics = await until("/issues/789/comments", (l) => l.some((c) => c.body === "Will merge after CI passes"));
  check("Edit: conversation comment updated on GitHub", ics.some((c) => c.body === "Will merge after CI passes"), JSON.stringify(ics));
  // Delete: the conversation comment and the inline comment.
  await page.locator(".panel", { hasText: "Will merge after CI passes" }).first().getByRole("button", { name: "Delete your comment" }).click();
  await page.getByText("Comment deleted on GitHub").first().waitFor({ timeout: 10000 });
  const afterDelete = await until("/issues/789/comments", (l) => !l.some((c) => c.body === "Will merge after CI passes"));
  check("Delete: conversation comment deleted on GitHub", !afterDelete.some((c) => c.body === "Will merge after CI passes"));
  await page.locator(".panel", { hasText: "Typo in this line (fixed wording)" }).first().getByRole("button", { name: "Delete your comment" }).click();
  const inlineAfter = await until("/pulls/789/comments", (l) => !l.some((c) => c.body.startsWith("Typo in this line")));
  check("Delete: inline review comment deleted on GitHub", !inlineAfter.some((c) => c.body.startsWith("Typo in this line")));
  check("Delete: review summary offers edit but not delete", (await page.locator(".panel", { hasText: "Two nits, otherwise good" }).first().getByRole("button", { name: "Delete your comment" }).count()) === 0);
  // Safe mode: stage a comment, edit it in the review, send it.
  await page.getByRole("button", { name: /Safe mode off/ }).click();
  await page.getByPlaceholder(/Comment on GitHub/).fill("Staged first draft");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await page.getByRole("button", { name: /Safe mode/ }).first().click();
  await page.locator(".staged-item").getByRole("button", { name: "Edit" }).click();
  await page.getByRole("textbox", { name: "Comment text" }).fill("Staged, then edited");
  await page.locator(".staged-item").getByRole("button", { name: "Save" }).click();
  await page.getByRole("button", { name: "Send all to GitHub" }).click();
  await page.getByText(/Sent 1 change/).waitFor({ timeout: 10000 });
  const conv = await until("/issues/789/comments", (l) => l.some((c) => c.body === "Staged, then edited"));
  check("Edit: staged comment edited in safe mode, edited text sent", conv.some((c) => c.body === "Staged, then edited") && !conv.some((c) => c.body === "Staged first draft"));
  await page.getByRole("button", { name: "Leave safe mode" }).click();
  await shot("comment-editing");
});

await step("PR details on Review overview", async () => {
  const pull = () => fetch(`${MOCK}/repos/ucb-bar/chipyard/pulls/789`).then((r) => r.json());
  const until = async (ok) => { let p = {}; for (let i = 0; i < 25 && !ok(p); i++) { p = await pull(); if (!ok(p)) await page.waitForTimeout(200); } return p; };
  await page.goto(`${APP}/#/review/ucb-bar/chipyard/789`);
  await page.getByRole("tab", { name: "Overview" }).or(page.getByRole("button", { name: "Overview", exact: true })).first().click();
  const details = page.locator('[aria-label="PR details"]');
  await details.waitFor({ timeout: 10000 });
  check("Details: overview shows author, reviewers, assignees, labels, milestone, last updated",
    (await details.textContent()).match(/Author.*Reviewers.*Assignees.*Labels.*Milestone.*Opened.*Last updated/s) !== null);
  // Milestone
  await details.getByRole("button", { name: "Edit Milestone" }).click();
  await page.locator(".modal").getByRole("button", { name: /1\.15\.0/ }).click();
  await details.getByText("⚑ 1.15.0").waitFor({ timeout: 10000 });
  check("Details: milestone set from the overview", (await until((p) => p.milestone?.title === "1.15.0")).milestone?.title === "1.15.0");
  // Assignees
  await details.getByRole("button", { name: "Edit Assignees" }).click();
  await page.getByRole("textbox", { name: "Edit assignees" }).fill("maintainer, @alice");
  await page.keyboard.press("Enter");
  await details.getByText("@alice").waitFor({ timeout: 10000 });
  const a = await until((p) => p.assignees?.length === 2);
  check("Details: assignees set from the overview", a.assignees?.map((x) => x.login).join(",") === "maintainer,alice");
  // Labels via the repository label picker is optional (mock has no labels endpoint); type them.
  await details.getByRole("button", { name: "Edit Labels" }).click();
  await page.getByRole("textbox", { name: "Edit labels" }).fill("bug, needs-review");
  await page.keyboard.press("Enter");
  await details.getByText("needs-review").waitFor({ timeout: 10000 });
  check("Details: labels set from the overview", (await until((p) => p.labels?.length === 2)).labels?.map((l) => l.name).join(",") === "bug,needs-review");
  // Reviewers: add one, then remove it again
  await details.getByRole("button", { name: "Edit Reviewers" }).click();
  const box = page.getByRole("textbox", { name: "Edit reviewers" });
  await box.fill(`${await box.inputValue()}, carol`.replace(/^, /, ""));
  await page.keyboard.press("Enter");
  check("Details: reviewer requested", (await until((p) => p.requested_reviewers?.some((r) => r.login === "carol"))).requested_reviewers?.some((r) => r.login === "carol"));
  await details.getByRole("button", { name: "Edit Reviewers" }).click();
  await box.fill((await box.inputValue()).split(",").map((x) => x.trim()).filter((x) => x !== "carol").join(", "));
  await page.keyboard.press("Enter");
  check("Details: review request withdrawn", !(await until((p) => !p.requested_reviewers?.some((r) => r.login === "carol"))).requested_reviewers?.some((r) => r.login === "carol"));
  await shot("pr-details");
});

await step("comment from the inbox pane", async () => {
  await page.goto(`${APP}/#/inbox`);
  await page.getByRole("tab", { name: /All open/ }).click();
  await page.locator(".list-row", { hasText: "ucb-bar/chipyard#789" }).click();
  const box = page.getByRole("textbox", { name: "Comment on this PR" });
  await box.waitFor({ timeout: 10000 });
  await box.fill("Posted from the inbox");
  await page.keyboard.press("Escape");
  check("Inbox comment: Escape keeps the pane and the text", (await box.isVisible()) && (await box.inputValue()) === "Posted from the inbox");
  await box.focus();
  await page.keyboard.press("Meta+Enter");
  await page.locator('[aria-label="GitHub comments"] article', { hasText: "Posted from the inbox" }).waitFor({ timeout: 10000 });
  const list = await fetch(`${MOCK}/repos/ucb-bar/chipyard/issues/789/comments`).then((r) => r.json());
  check("Inbox comment: posted to GitHub and shown in the pane", list.some((c) => c.body === "Posted from the inbox"));
  await shot("inbox-comment");
});

// ---- Keyboard review: r reviews up to the cursor, Shift+R marks the file and opens the next unreviewed one ----
await step("keyboard review", async () => {
  await page.goto(`${APP}/#/pr/ucb-bar/chipyard/789/files`);
  await page.locator(".rail").waitFor({ timeout: 10000 });
  const active = async () => (await page.locator(".tree-row.active").first().textContent())?.trim();
  const rows = await page.locator(".tree-row:not(.tree-folder)").count();
  await page.keyboard.press("Escape");
  const first = await active();
  const firstIndex = await page.locator(".tree-row:not(.tree-folder)").evaluateAll((els) => els.findIndex((el) => el.classList.contains("active")));
  // Reset this file first so the test does not depend on earlier steps.
  if (await page.getByRole("button", { name: "✓ Reviewed" }).count()) await page.getByRole("button", { name: "✓ Reviewed" }).click();
  await page.locator(".tree-row.active").first().click();
  await page.evaluate(() => (document.activeElement instanceof HTMLElement) && document.activeElement.blur());
  await page.keyboard.press("Tab");
  await page.waitForTimeout(150);
  await page.keyboard.press("r");
  await page.waitForTimeout(150);
  check("Keys: r reviews up to the cursor line", (await page.locator(".dl.reviewed").count()) > 0);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+R");
  await page.waitForTimeout(200);
  const after = await active();
  check("Keys: Shift+R keeps the file reviewed and opens the next unreviewed file", rows < 2 || after !== first, `${first} → ${after} (${rows} files)`);
  if (rows > 1) {
    await page.locator(".tree-row:not(.tree-folder)").nth(firstIndex).click();
    await page.waitForTimeout(150);
    check("Keys: the file marked with Shift+R is complete", (await page.locator(".toolbar .chip", { hasText: "complete" }).count()) > 0);
  }
  await shot("keyboard-review");
});

// ---- Keyboard review: Tab moves j/k into the code, m brings the review bar to the cursor ----
await step("keyboard cursor", async () => {
  await page.goto(`${APP}/#/pr/ucb-bar/chipyard/789/files`);
  await page.locator(".rail").waitFor({ timeout: 10000 });
  await page.locator(".tree-row:not(.tree-folder)").nth(0).click();
  await page.locator(".rail").waitFor();
  if (await page.getByRole("button", { name: "✓ Reviewed" }).count()) await page.getByRole("button", { name: "✓ Reviewed" }).click();
  await page.evaluate(() => (document.activeElement instanceof HTMLElement) && document.activeElement.blur());
  const activeFile = async () => (await page.locator(".tree-row.active").first().textContent())?.trim();
  const before = await activeFile();
  await page.keyboard.press("Tab");
  check("Cursor: Tab activates the code pane", (await page.locator('[data-review-pane="code"].pane-active').count()) === 1);
  await page.waitForTimeout(150);
  const first = await page.locator(".dl.cursor").first().textContent();
  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await page.waitForTimeout(150);
  const moved = await page.locator(".dl.cursor").first().textContent();
  check("Cursor: j moves the line cursor, not the file", (await page.locator(".dl.cursor").count()) === 1 && moved !== first && (await activeFile()) === before, `${first} → ${moved}`);
  const frontierBefore = Number(await page.locator(".rail").getAttribute("aria-valuenow"));
  await page.keyboard.press("r");
  await page.waitForTimeout(150);
  const frontierAfter = Number(await page.locator(".rail").getAttribute("aria-valuenow"));
  check("Cursor: r moves the review bar to the cursor line (up or down)", frontierAfter !== frontierBefore && (await page.locator(".dl.cursor.reviewed").count()) === 1, `${frontierBefore} → ${frontierAfter}`);
  await page.keyboard.press("k");
  await page.waitForTimeout(100);
  check("Cursor: k moves back up", (await page.locator(".dl.cursor").first().textContent()) !== moved);
  await page.keyboard.press("Tab");
  check("Cursor: Tab returns to the file list", (await page.locator('[data-review-pane="files"].pane-active').count()) === 1);
  await page.keyboard.press("j");
  await page.waitForTimeout(150);
  check("Cursor: j in the file list switches files", (await activeFile()) !== before);
  await shot("keyboard-cursor");
});

// ---- Vim keys in Review: gg / G, :123, / ----
await step("vim keys", async () => {
  await page.goto(`${APP}/#/pr/ucb-bar/chipyard/789/files`);
  await page.locator(".rail").waitFor({ timeout: 10000 });
  await page.locator(".tree-row:not(.tree-folder)").nth(0).click();
  await page.locator(".rail").waitFor();
  await page.evaluate(() => (document.activeElement instanceof HTMLElement) && document.activeElement.blur());
  await page.keyboard.press("Tab");
  await page.waitForTimeout(150);
  const cursorText = async () => (await page.locator(".dl.cursor").first().textContent()) ?? "";
  await page.keyboard.press("Shift+G");
  await page.waitForTimeout(150);
  const last = await cursorText();
  await page.keyboard.press("g");
  await page.waitForTimeout(100);
  check("Vim: a single g does nothing (Impact no longer on g)", (await page.getByRole("dialog").count()) === 0 && (await cursorText()) === last);
  await page.keyboard.press("g");
  await page.waitForTimeout(150);
  const first = await cursorText();
  check("Vim: G goes to the last line, gg to the first", last !== first && first.includes("10"), `${first.trim()} / ${last.trim()}`);
  await page.keyboard.press(":");
  await page.getByRole("textbox", { name: "Go to line" }).waitFor({ timeout: 3000 });
  await page.keyboard.type("15");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  check("Vim: :15 puts the cursor on line 15", (await page.locator(".dl.cursor .no").nth(1).textContent())?.trim() === "15" && (await page.getByRole("textbox", { name: "Go to line" }).count()) === 0, (await cursorText()).trim());
  const fileBefore = (await page.locator(".tree-row.active").first().textContent())?.trim();
  await page.keyboard.press("l");
  await page.waitForTimeout(200);
  const fileAfter = (await page.locator(".tree-row.active").first().textContent())?.trim();
  await page.keyboard.press("h");
  await page.waitForTimeout(200);
  const fileBack = (await page.locator(".tree-row.active").first().textContent())?.trim();
  check("Vim: l / h in the code pane go to the next / previous file", fileAfter !== fileBefore && fileBack === fileBefore && (await page.locator('[data-review-pane="code"].pane-active').count()) === 1, `${fileBefore} → ${fileAfter} → ${fileBack}`);
  await page.keyboard.press("/");
  await page.waitForTimeout(150);
  check("Vim: / in the code opens Find in code", await page.getByRole("textbox", { name: "Find in code" }).evaluate((el) => el === document.activeElement));
  await page.keyboard.press("Escape");
  await page.evaluate(() => (document.activeElement instanceof HTMLElement) && document.activeElement.blur());
  await page.keyboard.press("Tab");
  await page.waitForTimeout(100);
  await page.keyboard.press("/");
  await page.waitForTimeout(100);
  check("Vim: / in the file list focuses the file filter", await page.getByRole("textbox", { name: "Filter files" }).evaluate((el) => el === document.activeElement));
  await shot("vim-keys");
});

check("no uncaught page errors", errors.length === 0, errors.join(" | "));
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
await browser.close();
process.exit(failed ? 1 : 0);
