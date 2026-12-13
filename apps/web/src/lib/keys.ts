import { useEffect, useRef } from "react";
import { useApp, DEFAULT_KEYS } from "./store";

export type Action = keyof typeof DEFAULT_KEYS;

/**
 * Defaults that were later removed or changed. A saved binding still equal to one of these is
 * treated as the current default, so old settings don't keep a key that now means something else
 * (e.g. Impact's old "g" would fire on the first g of "g g").
 */
const RETIRED: Partial<Record<string, string[]>> = { impact: ["g"], markReviewed: ["r"], frontierToCursor: ["m"], postpone: ["l"] };

/** The binding in effect for an action: the user's, unless it is a retired default. */
export function bindingFor(action: string): string {
  const saved = useApp.getState().settings_().keybindings[action];
  if (saved !== undefined && !RETIRED[action]?.includes(saved)) return saved;
  return DEFAULT_KEYS[action] ?? "";
}

/** One key of a binding. A sequence ("g g") is matched separately, key by key. */
export function matches(e: KeyboardEvent, binding: string): boolean {
  const parts = binding.toLowerCase().split("+");
  const key = parts.pop()!;
  const mod = parts.includes("mod");
  const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform);
  if (mod && !(isMac ? e.metaKey : e.ctrlKey)) return false;
  if ((!mod && (e.metaKey || e.ctrlKey)) || (mod && e.metaKey && e.ctrlKey)) return false;
  // Punctuation is matched by the character it types (":" needs Shift on most layouts, "/" doesn't).
  const punctuation = key.length === 1 && !/[a-z0-9]/.test(key);
  if (!punctuation && parts.includes("shift") !== e.shiftKey) return false;
  if (parts.includes("alt") !== e.altKey) return false;
  return e.key.toLowerCase() === key;
}

/** Fixed alternative bindings that always work in addition to the configurable one. */
const ALIASES: Partial<Record<Action, string[]>> = { palette: ["mod+p"] };

/** The keydown before the current one, for sequences like "g g" (1 s apart at most). */
let previous: { e: KeyboardEvent; at: number } | null = null;
let current: { e: KeyboardEvent; at: number } | null = null;
if (typeof window !== "undefined") {
  window.addEventListener("keydown", (e) => {
    if (["Shift", "Control", "Alt", "Meta"].includes(e.key)) return;
    previous = current;
    current = { e, at: Date.now() };
  }, true);
}

function matchesBinding(e: KeyboardEvent, binding: string): boolean {
  const steps = binding.trim().split(/\s+/);
  if (steps.length === 1) return matches(e, binding);
  if (steps.length !== 2 || !matches(e, steps[1]!)) return false;
  const before = previous;
  if (!before || Date.now() - before.at > 1000 || typing(before.e) || !matches(before.e, steps[0]!)) return false;
  previous = null; // "g g g" fires once, not twice
  current = null;
  return true;
}

function typing(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
}

/** Bind configurable actions while the component is mounted. */
export function useActions(handlers: Partial<Record<Action, (e: KeyboardEvent) => void>>, deps: unknown[] = []): void {
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      for (const [action, fn] of Object.entries(ref.current)) {
        const primary = bindingFor(action);
        if (!fn) continue;
        for (const b of [primary, ...(ALIASES[action as Action] ?? [])]) {
          if (!b) continue;
          if (!b.includes("mod") && (typing(e) || (action !== "entry" && document.querySelector(".overlay:not([inert]), #workspace-content[inert]")))) continue;
          if (matchesBinding(e, b)) {
            e.preventDefault();
            fn(e);
            return;
          }
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

export function keyLabel(action: Action | string): string {
  const b = bindingFor(action);
  const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform);
  const names: Record<string, string> = isMac ? { mod: "⌘", shift: "⇧", alt: "⌥" } : { mod: "Ctrl", shift: "Shift", alt: "Alt" };
  const parts = b === "+" ? ["+"] : b.split("+");
  return parts.map((p, i) => (i < parts.length - 1 ? names[p.toLowerCase()] ?? p : p.toUpperCase())).join(isMac ? "" : "+");
}
