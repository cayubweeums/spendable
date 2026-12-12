import { guard, readJson } from "@/core/http";
import { getNotifyConfig, previewNotify, saveNotifyConfig } from "@/core/service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET(request: Request) {
  return guard(request, () => {
    const config = getNotifyConfig();
    return { ...config, preview: previewNotify() };
  });
}

export function PATCH(request: Request) {
  return guard(request, async () => {
    const body = await readJson(request);
    const ntfy =
      body.ntfy && typeof body.ntfy === "object" && !Array.isArray(body.ntfy)
        ? (body.ntfy as Record<string, unknown>)
        : undefined;
    const discord =
      body.discord && typeof body.discord === "object" && !Array.isArray(body.discord)
        ? (body.discord as Record<string, unknown>)
        : undefined;
    const config = saveNotifyConfig({
      on: typeof body.on === "boolean" ? body.on : undefined,
      everyHours: typeof body.everyHours === "number" ? body.everyHours : undefined,
      at: typeof body.at === "string" ? body.at : undefined,
      template: typeof body.template === "string" ? body.template : undefined,
      ntfy: ntfy
        ? {
            on: typeof ntfy.on === "boolean" ? ntfy.on : undefined,
            server: typeof ntfy.server === "string" ? ntfy.server : undefined,
            topic: typeof ntfy.topic === "string" ? ntfy.topic : undefined,
            token: typeof ntfy.token === "string" ? ntfy.token : undefined,
          }
        : undefined,
      discord: discord
        ? {
            on: typeof discord.on === "boolean" ? discord.on : undefined,
            webhookUrl: typeof discord.webhookUrl === "string" ? discord.webhookUrl : undefined,
          }
        : undefined,
    });
    return { ...config, preview: previewNotify(config.template) };
  });
}
