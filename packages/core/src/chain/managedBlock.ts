/**
 * Managed Markdown block in PR descriptions (design §2.3).
 *
 *   <!-- nonlinear:chain:start v1 id=chain_01 -->
 *   Do Not Delete, PR Stack managed by [Nonlinear](https://nonlinear.cx/)
 *   Depends-On: https://github.com/o/r/pull/1
 *   PR-Stack: https://github.com/o/r/pull/1 -> https://github.com/o/s/pull/2
 *   <!-- nonlinear:chain:end -->
 *
 * A PR belongs to exactly one chain, so a description holds at most one of our
 * blocks: a write replaces the block with the same managed ID (else the first of
 * ours) and removes any other block of ours, e.g. left over from two chains that
 * were later joined. Unrelated text and other tools' metadata are preserved
 * byte-for-byte.
 */
import { parsePRKey, prUrl, type PRKey } from "../ids";
import { flattenSpec, hasGroups, renderStackSpec, type StackSpec } from "./stackTree";

export const BLOCK_VERSION = 1;
/** Visible notice at the top of every managed block; re-added on each write if someone removed it. */
export const MANAGED_NOTE = "Do Not Delete, PR Stack managed by [Nonlinear](https://nonlinear.cx/)";
const START_RE = (id: string) =>
  new RegExp(`<!--\\s*(?:nonlinear|maintainer-workbench):chain:start\\s+v\\d+\\s+id=${escapeRe(id)}\\s*-->`, "i");
const END_RE = /<!--\s*(?:nonlinear|maintainer-workbench):chain:end\s*-->/i;
const ANY_START_RE = /<!--\s*(?:nonlinear|maintainer-workbench):chain:start\s+v\d+\s+id=([A-Za-z0-9_-]+)\s*-->/gi;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface ManagedBlockContent {
  chainId: string;
  /** Direct prerequisites of the PR whose body this is. */
  dependsOn: PRKey[];
  /** Ordered stack, top-down (each PR depends on everything above it). */
  stack: PRKey[];
  /** Optional grouping of `stack`, written as `[a -> b] -> c`. Its flattened order must equal `stack`. */
  layout?: StackSpec;
}

function url(k: PRKey): string {
  const r = parsePRKey(k);
  if (!r) throw new Error(`Invalid PR key ${k}`);
  return prUrl(r);
}

export function renderManagedBlock(c: ManagedBlockContent): string {
  if (!/^[A-Za-z0-9_-]+$/.test(c.chainId)) throw new Error("Invalid chain id");
  const lines = [`<!-- nonlinear:chain:start v${BLOCK_VERSION} id=${c.chainId} -->`, MANAGED_NOTE];
  for (const d of c.dependsOn) lines.push(`Depends-On: ${url(d)}`);
  if (c.stack.length > 1) {
    const grouped = c.layout && hasGroups(c.layout) && flattenSpec(c.layout).join() === c.stack.join();
    lines.push(`PR-Stack: ${grouped ? renderStackSpec(c.layout!, url) : c.stack.map(url).join(" -> ")}`);
  }
  lines.push("<!-- nonlinear:chain:end -->");
  return lines.join("\n");
}

export interface BlockLocation {
  start: number;
  end: number; // exclusive, after end marker
  text: string;
}

export function findManagedBlock(body: string, chainId: string): BlockLocation | null {
  const s = START_RE(chainId).exec(body);
  if (!s) return null;
  const rest = body.slice(s.index);
  const e = END_RE.exec(rest);
  if (!e) return null;
  const end = s.index + e.index + e[0].length;
  return { start: s.index, end, text: body.slice(s.index, end) };
}

/** Every one of our blocks in a description, whatever its id, in order. */
export function findAllManagedBlocks(body: string): (BlockLocation & { id: string })[] {
  const out: (BlockLocation & { id: string })[] = [];
  for (const s of body.matchAll(ANY_START_RE)) {
    if (out.length && s.index! < out[out.length - 1]!.end) continue; // start marker inside a previous block
    const e = END_RE.exec(body.slice(s.index!));
    if (!e) continue;
    const end = s.index! + e.index + e[0].length;
    out.push({ id: s[1]!, start: s.index!, end, text: body.slice(s.index!, end) });
  }
  return out;
}

function cut(body: string, start: number, end: number): string {
  const before = body.slice(0, start).replace(/\s+$/, "");
  const after = body.slice(end).replace(/^\s+/, "");
  if (!before) return after;
  return after ? `${before}\n\n${after}` : `${before}\n`;
}

/**
 * Insert or replace our block (appended at the end when there is none). Exactly
 * one block of ours remains: the one with the same id, else the first, is
 * replaced in place and any others are removed.
 */
export function upsertManagedBlock(body: string | null | undefined, c: ManagedBlockContent): string {
  const b = body ?? "";
  const block = renderManagedBlock(c);
  const blocks = findAllManagedBlocks(b);
  if (!blocks.length) {
    const trimmed = b.replace(/\s+$/, "");
    return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  }
  const keep = blocks.find((x) => x.id === c.chainId) ?? blocks[0]!;
  let out = b;
  for (const x of [...blocks].reverse()) {
    out = x === keep ? out.slice(0, x.start) + block + out.slice(x.end) : cut(out, x.start, x.end);
  }
  return out;
}

export function removeManagedBlock(body: string, chainId: string): string {
  const loc = findManagedBlock(body, chainId);
  if (!loc) return body;
  const before = body.slice(0, loc.start).replace(/\s+$/, "");
  const after = body.slice(loc.end).replace(/^\s+/, "");
  return after ? `${before}\n\n${after}` : before ? `${before}\n` : "";
}

export type RebaseOutcome =
  | { kind: "unchanged-remote"; body: string }
  | { kind: "rebased"; body: string; note: string }
  | { kind: "conflict"; reason: string; remoteBlock: string | null; baseBlock: string | null };

/**
 * Concurrency-safe update (§2.3). `base` is the description we last fetched,
 * `remote` is the description fetched immediately before writing.
 *  - remote == base           → write our desired body
 *  - only non-block text changed remotely → rebase our block onto remote
 *  - our managed block was changed remotely by someone else → conflict
 */
export function rebaseManagedUpdate(base: string, remote: string, desired: ManagedBlockContent): RebaseOutcome {
  const next = upsertManagedBlock(remote, desired);
  if (base === remote) return { kind: "unchanged-remote", body: next };
  // All of our blocks count: someone editing any of them on GitHub is a conflict.
  const ours = (body: string) => findAllManagedBlocks(body).map((x) => x.text).join("\n\n") || null;
  const baseBlock = ours(base);
  const remoteBlock = ours(remote);
  if (normalize(baseBlock) !== normalize(remoteBlock)) {
    return {
      kind: "conflict",
      reason: remoteBlock
        ? "The managed chain block was edited on GitHub since it was last fetched."
        : "The managed chain block was removed on GitHub since it was last fetched.",
      remoteBlock,
      baseBlock,
    };
  }
  return { kind: "rebased", body: next, note: "Description changed on GitHub; only the managed block was updated." };
}

function normalize(s: string | null): string | null {
  return s === null ? null : s.replace(/\r\n/g, "\n").trim();
}
