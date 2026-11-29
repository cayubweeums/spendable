import { apiContract } from "@/core/contract";
import { handle } from "@/core/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET() {
  return handle(() => apiContract);
}
