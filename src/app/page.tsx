import type { Metadata } from "next";
import { cookies } from "next/headers";
import { siteConfig } from "@/config/seo";
import PublicLandingView from "@/components/PublicLandingView";
import HomeClient from "./HomeClient";

export const metadata: Metadata = {
  title: siteConfig.title,
  description: siteConfig.description,
  alternates: {
    canonical: "/",
  },
  openGraph: {
    title: siteConfig.title,
    description: siteConfig.description,
    url: "/",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: siteConfig.title,
    description: siteConfig.description,
  },
};

export default async function HomePage() {
  const cookieStore = await cookies();
  const hasAuthCookie = cookieStore
    .getAll()
    .some((cookie) => cookie.name.startsWith("sb-") && cookie.name.includes("-auth-token"));

  if (!hasAuthCookie) {
    return <PublicLandingView />;
  }

  return <HomeClient initialHasAuthCookie={true} />;
}
