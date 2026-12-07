import { useState } from "react";

/** In-place editor for a comment body: ⌘/Ctrl+Enter saves, Escape cancels. */
export function EditBox({ initial, label, saveLabel = "Save", busy = false, note, onSave, onCancel }: {
  initial: string;
  label: string;
  saveLabel?: string;
  busy?: boolean;
  /** small hint under the box (e.g. "Saved on GitHub; visible to everyone") */
  note?: string;
  onSave: (body: string) => void;
  onCancel: () => void;
}) {
  const [body, setBody] = useState(initial);
  const changed = body.trim() !== initial.trim() && !!body.trim();
  return (
    <form className="col edit-box" style={{ gap: 6 }} onSubmit={(e) => { e.preventDefault(); if (changed && !busy) onSave(body); }}>
      <textarea className="input" aria-label={label} autoFocus value={body} rows={Math.min(14, Math.max(3, body.split("\n").length + 1))}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            e.stopPropagation();
            if (changed && !busy) onSave(body);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }} />
      <div className="row">
        <button className="btn primary sm" disabled={!changed || busy}>{busy ? "Saving…" : saveLabel}</button>
        <button type="button" className="btn sm" onClick={onCancel}>Cancel</button>
        {note && <span className="faint small">{note}</span>}
      </div>
    </form>
  );
}
