import { SYNC_HOUR_CHOICES, syncIsDue, type SyncSchedule } from "./sync-due";
import { SpendableError } from "./errors";

export const NOTIFY_HOUR_CHOICES = SYNC_HOUR_CHOICES;

export const NOTIFY_VARS = [
  { key: "spendable_amount", label: "Spendable" },
  { key: "current_balance", label: "Bank balance" },
  { key: "upcoming_bill", label: "Upcoming bill" },
  { key: "recent_transactions", label: "Recent charges" },
  { key: "days_until_payday", label: "Days to payday" },
  { key: "next_payday", label: "Next payday" },
  { key: "month_gap", label: "Month under/over" },
  { key: "buffer", label: "Buffer" },
] as const;

export type NotifyVarKey = (typeof NOTIFY_VARS)[number]["key"];

export const DEFAULT_NOTIFY_TEMPLATE = "Spendable {{spendable_amount}} · Bank {{current_balance}}";

export type NotifyConfig = {
  on: boolean;
  everyHours: number;
  at: string;
  template: string;
  lastSentAt: string | null;
  ntfy: { on: boolean; server: string; topic: string; token: string };
  discord: { on: boolean; webhookUrl: string };
};

export function defaultNotifyConfig(): NotifyConfig {
  return {
    on: false,
    everyHours: 24,
    at: "",
    template: DEFAULT_NOTIFY_TEMPLATE,
    lastSentAt: null,
    ntfy: { on: false, server: "https://ntfy.sh", topic: "", token: "" },
    discord: { on: false, webhookUrl: "" },
  };
}

export function parseNotifyConfig(raw: string | null | undefined): NotifyConfig {
  const base = defaultNotifyConfig();
  if (!raw) return base;
  try {
    const parsed = JSON.parse(raw) as Partial<NotifyConfig>;
    const hours = Number(parsed.everyHours);
    const everyHours = (NOTIFY_HOUR_CHOICES as readonly number[]).includes(hours) ? hours : base.everyHours;
    const at = typeof parsed.at === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(parsed.at) ? parsed.at : "";
    const template =
      typeof parsed.template === "string" && parsed.template.trim() !== ""
        ? parsed.template.slice(0, 2000)
        : base.template;
    const ntfy = parsed.ntfy && typeof parsed.ntfy === "object" ? parsed.ntfy : base.ntfy;
    const discord = parsed.discord && typeof parsed.discord === "object" ? parsed.discord : base.discord;
    return {
      on: parsed.on === true,
      everyHours,
      at,
      template,
      lastSentAt: typeof parsed.lastSentAt === "string" ? parsed.lastSentAt : null,
      ntfy: {
        on: ntfy.on === true,
        server: typeof ntfy.server === "string" && ntfy.server.trim() !== "" ? ntfy.server.trim().slice(0, 200) : base.ntfy.server,
        topic: typeof ntfy.topic === "string" ? ntfy.topic.trim().slice(0, 120) : "",
        token: typeof ntfy.token === "string" ? ntfy.token.trim().slice(0, 200) : "",
      },
      discord: {
        on: discord.on === true,
        webhookUrl: typeof discord.webhookUrl === "string" ? discord.webhookUrl.trim().slice(0, 400) : "",
      },
    };
  } catch {
    return base;
  }
}

export function renderNotifyTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_, key: string) => values[key.toLowerCase()] ?? "");
}

export function notifyIsDue(config: NotifyConfig, now = Date.now()): boolean {
  const schedule: SyncSchedule = { on: config.on, everyHours: config.everyHours, at: config.at };
  return syncIsDue(config.lastSentAt, schedule, now);
}

export function validateNotifyPatch(config: NotifyConfig): void {
  if (!(NOTIFY_HOUR_CHOICES as readonly number[]).includes(config.everyHours)) {
    throw new SpendableError("Not a choice.", "bad_notify");
  }
  if (config.at !== "" && !/^([01]\d|2[0-3]):[0-5]\d$/.test(config.at)) {
    throw new SpendableError("Bad time.", "bad_notify");
  }
  if (config.template.trim() === "") throw new SpendableError("Write a message.", "bad_notify");
  if (config.ntfy.on) {
    if (!config.ntfy.topic) throw new SpendableError("ntfy needs a topic.", "bad_notify");
    try {
      const url = new URL(config.ntfy.server);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("bad");
    } catch {
      throw new SpendableError("ntfy server must be a URL.", "bad_notify");
    }
  }
  if (config.discord.on) {
    try {
      const url = new URL(config.discord.webhookUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("bad");
    } catch {
      throw new SpendableError("Discord needs a webhook URL.", "bad_notify");
    }
  }
}

type FetchLike = typeof fetch;

export async function deliverNtfy(
  opts: { server: string; topic: string; token: string; body: string },
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const base = opts.server.replace(/\/$/, "");
  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
    Title: "spendable",
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const response = await fetchImpl(`${base}/${encodeURIComponent(opts.topic)}`, {
    method: "POST",
    headers,
    body: opts.body,
  });
  if (!response.ok) {
    throw new SpendableError(`ntfy returned ${response.status}.`, "notify_failed");
  }
}

export async function deliverDiscord(
  opts: { webhookUrl: string; body: string },
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const response = await fetchImpl(opts.webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: opts.body.slice(0, 2000) }),
  });
  if (!response.ok) {
    throw new SpendableError(`Discord returned ${response.status}.`, "notify_failed");
  }
}

export async function deliverNotify(
  config: NotifyConfig,
  body: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ ntfy: boolean; discord: boolean }> {
  if (!config.ntfy.on && !config.discord.on) {
    throw new SpendableError("Turn on ntfy or Discord first.", "bad_notify");
  }
  const sent = { ntfy: false, discord: false };
  if (config.ntfy.on) {
    await deliverNtfy({ ...config.ntfy, body }, fetchImpl);
    sent.ntfy = true;
  }
  if (config.discord.on) {
    await deliverDiscord({ webhookUrl: config.discord.webhookUrl, body }, fetchImpl);
    sent.discord = true;
  }
  return sent;
}
