import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { cookies } from "next/headers";

export const metadata: Metadata = {
  title: "Settings",
  description: "Configure your arthaX profile, connected brokerage APIs, security preferences, and workspace integrations.",
  robots: {
    index: false,
    follow: false,
  },
};

export default async function SettingsPage() {
  const cookieStore = await cookies();
  const hasAuthCookie = cookieStore
    .getAll()
    .some((cookie) => cookie.name.startsWith("sb-") && cookie.name.includes("-auth-token"));

  if (!hasAuthCookie) {
    redirect("/login?next=%2F%3Ftab%3Dsettings");
  }

  redirect("/?tab=settings");
}
