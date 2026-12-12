"use client";

import { useState } from "react";
import { MenuSelect } from "@/components/menu-select";

const choices = [
  ["1", "1 hour"],
  ["6", "6 hours"],
  ["12", "12 hours"],
  ["24", "1 day"],
  ["168", "7 days"],
] as const;

export function NotifyScheduleFields({ on, everyHours, at }: { on: boolean; everyHours: number; at: string }) {
  const [enabled, setEnabled] = useState(on);
  return (
    <div className="row">
      <label className="check">
        <input
          type="checkbox"
          name="notifyOn"
          value="1"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
        />
        Send on a schedule
      </label>
      {enabled ? (
        <>
          <label>
            Every
            <MenuSelect name="notifyEvery" defaultValue={String(everyHours)} label="Every" options={choices} />
          </label>
          <label>
            At
            <input type="time" name="notifyAt" defaultValue={at} />
          </label>
        </>
      ) : null}
    </div>
  );
}
