import { NextRequest, NextResponse } from "next/server";
import { rateLimit } from "@/utils/rateLimit";
import { POPULAR_BONDS } from "@/utils/bondDirectory";

export async function GET(req: NextRequest) {
  if (req) {
    const clientIp =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip") ||
      "anonymous";
    const rl = await rateLimit(`bonds_dir:${clientIp}`, 120, 60);
    if (!rl.success) {
      return NextResponse.json(
        { success: false, error: "Too many requests. Please slow down." },
        { status: 429 }
      );
    }
  }

  return NextResponse.json(
    {
      success: true,
      presets: POPULAR_BONDS,
    },
    {
      headers: {
        "Cache-Control": "public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800",
      },
    }
  );
}
