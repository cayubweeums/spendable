import { guard, readJson } from "@/core/http";
import { sendNotify } from "@/core/service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function POST(request: Request) {
  return guard(request, async () => {
    let force = false;
    if (request.headers.get("content-type")?.includes("application/json")) {
      const body = await readJson(request).catch(() => ({}) as Record<string, unknown>);
      force = body.force === true;
    }
    return sendNotify({ force });
  });
}
