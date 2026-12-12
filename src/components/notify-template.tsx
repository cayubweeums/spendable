"use client";

import { useMemo, useRef, useState } from "react";
import { NOTIFY_VARS } from "@/core/notify";

export function NotifyTemplate({
  template,
  preview,
  values,
}: {
  template: string;
  preview: string;
  values: Record<string, string>;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(template);
  const live = useMemo(() => {
    return text.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_, key: string) => values[key.toLowerCase()] ?? "");
  }, [text, values]);

  function insert(key: string) {
    const chip = `{{${key}}}`;
    const node = area.current;
    if (!node) {
      setText((current) => `${current}${current.endsWith(" ") || current === "" ? "" : " "}${chip}`);
      return;
    }
    const start = node.selectionStart ?? text.length;
    const end = node.selectionEnd ?? text.length;
    const next = `${text.slice(0, start)}${chip}${text.slice(end)}`;
    setText(next);
    requestAnimationFrame(() => {
      node.focus();
      const cursor = start + chip.length;
      node.setSelectionRange(cursor, cursor);
    });
  }

  return (
    <div className="stack notify-template">
      <label>
        Message
        <textarea
          ref={area}
          name="template"
          value={text}
          onChange={(event) => setText(event.target.value)}
          rows={4}
          maxLength={2000}
          spellCheck={false}
          required
        />
      </label>
      <div className="chip-row" role="group" aria-label="Insert a value">
        {NOTIFY_VARS.map((item) => (
          <button key={item.key} type="button" className="chip" onClick={() => insert(item.key)}>
            {item.label}
          </button>
        ))}
      </div>
      <p className="notify-preview">
        <span className="kicker">Preview</span>
        {live || preview}
      </p>
    </div>
  );
}
