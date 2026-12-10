import { cowService } from "@/lib/cow/live";
import { MAX_APP_DATA_BYTES } from "@/lib/cow/appData";
import { clientOf, cowUnavailable, reply } from "../reply";

/**
 * GET /api/cow/app-data?hash=0x...   Is this app data document stored at CoW Protocol (Base)?
 * PUT /api/cow/app-data { fullAppData }   Store a Stackday recurring-buy document at CoW, then read it back.
 *
 * Only documents this app builds are accepted (one pollFunds pre-hook on CoW's poller), and the hash is computed on
 * the server. See lib/cow/server.ts for the limits. The page sends the setup transaction only after a confirmed PUT.
 */
export async function GET(request: Request) {
  const off = cowUnavailable();
  if (off) return off;
  return reply(await cowService.getAppData(new URL(request.url).searchParams.get("hash"), clientOf(request)));
}

export async function PUT(request: Request) {
  const off = cowUnavailable();
  if (off) return off;
  const text = await request.text().catch(() => "");
  if (text.length > MAX_APP_DATA_BYTES * 2) return reply({ status: 413, body: { ok: false, error: "Too large." } });
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    return reply({ status: 400, body: { ok: false, error: "Send JSON." } });
  }
  return reply(await cowService.uploadAppData(body, clientOf(request)));
}
