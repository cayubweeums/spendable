"use client";

import { useEffect } from "react";
import { notifyIsDue, type NotifyConfig } from "@/core/notify";

export function AutoNotify({ config }: { config: NotifyConfig }) {
  useEffect(() => {
    if (!notifyIsDue(config)) return;
    if (!config.ntfy.on && !config.discord.on) return;
    let stop = false;
    fetch("/api/v1/notifications/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force: false }),
    })
      .then(() => undefined)
      .catch(() => undefined);
    return () => {
      stop = true;
      void stop;
    };
  }, [config]);

  return null;
}
