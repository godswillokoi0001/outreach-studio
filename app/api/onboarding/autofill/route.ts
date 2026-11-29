import { NextRequest, NextResponse } from "next/server";
import { handleApiError } from "@/lib/api-helpers";
import { scanWebsiteForOnboardingServer } from "@/lib/onboarding-server";
import { normalizeUrlInput, validateUrlStrict } from "@/lib/onboarding";
import { verifyRequest } from "@/lib/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 20;

const AUTOFILL_DEADLINE_MS = 6_000;

const CATEGORY_HINTS: { category: string; pattern: RegExp }[] = [
  { category: "Web Design & Frontend", pattern: /\b(web ?site|web ?design|frontend|wordpress|shopify|webflow|squarespace|landing page|redesign)\b/i },
  { category: "Marketing & Paid Ads", pattern: /\b(paid ads?|google ads|meta ads|facebook ads|ppc|performance marketing|media buying|funnel|lead gen)\b/i },
  { category: "SEO & Content", pattern: /\b(seo|search engine|content marketing|copywriting|blog|organic growth|keywords?)\b/i },
  { category: "Software / AI Automation", pattern: /\b(app|software|saas|automation|\bai\b|api|platform|development|custom code|workflow)\b/i },
  { category: "Design & Creative / Video", pattern: /\b(design|branding|logo|identity|video|motion|photography|creative|illustration|editing)\b/i },
  { category: "Consulting & Strategy", pattern: /\b(consult|strategy|advisory|fractional|coach|growth partner|operations)\b/i },
  { category: "Recruiting / B2B Services", pattern: /\b(recruit|staffing|talent|hiring|b2b|outsourc|sales partner|lead generation agency)\b/i },
];

const AUDIENCE_HINTS: { audience: string; pattern: RegExp }[] = [
  { audience: "Churches & Nonprofits", pattern: /\b(church|ministr|non ?profit|charity|congregation|mission)\b/i },
  { audience: "Clinics & Healthcare", pattern: /\b(clinic|dental|dentist|medical|health|patient|therapy|physio|wellness)\b/i },
  { audience: "Local Service Businesses", pattern: /\b(plumb|roof|hvac|electrician|landscap|clean|local service|contractor|restaurant|cafe|salon)\b/i },
  { audience: "E-Commerce & DTC", pattern: /\b(e-?commerce|shopify|store|dtc|retail|products?|brand)\b/i },
  { audience: "SaaS & Tech", pattern: /\b(saas|software|startup|tech|platform|b2b)\b/i },
  { audience: "Agencies & Studios", pattern: /\b(agenc|studio|design team|creative partner)\b/i },
  { audience: "Real Estate & Contractors", pattern: /\b(real estate|realtor|property|homes|builder|remodel)\b/i },
  { audience: "Coaches & Creators", pattern: /\b(coach|creator|course|newsletter|community|personal brand)\b/i },
];

function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function volumeHint(text: string): string {
  const match = /\b(\d{2,4})\s*(\+\s*)?(?:clients?|customers?|projects?|families?|members?|patients?|businesses?)\b/i.exec(
    text,
  );
  return match ? `${match[1]} ${match[2] ? "+ " : ""}${match[3] ?? "clients"}`.replace(/\s+/g, " ") : "";
}

/**
 * Optional 1-click magic shortcut: read the user's own homepage and pre-select
 * the taps. Always returns 200 with whatever it could verify — the flow never
 * depends on it and works perfectly without a website.
 */
export async function POST(req: NextRequest) {
  try {
    await verifyRequest(req);
    const body = (await req.json().catch(() => ({}))) as { url?: unknown };
    const raw = typeof body.url === "string" ? body.url.trim().slice(0, 500) : "";
    if (!raw || !validateUrlStrict(raw)) {
      return NextResponse.json({ found: false, error: "Enter a valid website address (or skip this)." }, { status: 200 });
    }

    const url = normalizeUrlInput(raw);
    const scan = await withDeadline(scanWebsiteForOnboardingServer(url), AUTOFILL_DEADLINE_MS);
    if (!scan?.found) {
      return NextResponse.json(
        {
          found: false,
          website: url,
          message: "We could not read that site yet — no problem, tap your details below.",
        },
        { status: 200, headers: { "Cache-Control": "private, no-store, max-age=0" } },
      );
    }

    const haystack = [scan.businessName, scan.description, scan.offer, ...scan.services].join(" ");
    const offerCategories = CATEGORY_HINTS.filter((hint) => hint.pattern.test(haystack))
      .map((hint) => hint.category)
      .slice(0, 3);
    const audiences = AUDIENCE_HINTS.filter((hint) => hint.pattern.test(haystack))
      .map((hint) => hint.audience)
      .slice(0, 3);

    return NextResponse.json(
      {
        found: true,
        website: url,
        businessName: scan.businessName,
        description: scan.description,
        services: scan.services,
        offerCategory: offerCategories[0] ?? "",
        offerCategories,
        audiences,
        outcomeSuggestion: scan.offer || scan.description.slice(0, 120),
        locations: /united states|usa|u\.s\.|america/i.test(`${scan.location} ${haystack}`) ? ["United States"] : [],
        proof: scan.socials.linkedin || "",
        volume: volumeHint(haystack),
      },
      { headers: { "Cache-Control": "private, no-store, max-age=0" } },
    );
  } catch (err) {
    return handleApiError(err);
  }
}
