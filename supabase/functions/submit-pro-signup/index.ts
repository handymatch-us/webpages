// HandyMatch: receives the pro sign-up form and saves it as an application.
// Runs in the shared LocalConnect project; HandyMatch data lives in the
// separate `handymatch` schema, reached with a direct database connection.
//
// Public endpoint (no login), so it validates everything itself: allowed
// website origins only, a hidden spam field, strict field checks, and a
// per-phone limit. Applications land in handymatch.pro_applications with
// status "new". A person reviews each one, creates the pro's login and row in
// handymatch.pros, and sets pro_id.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });

const ALLOWED_ORIGINS = new Set([
  "https://handymatch-us.github.io",
  "https://handymatch.us",
  "https://www.handymatch.us",
]);

// Checkbox values on pros.html -> service_type values in the database.
const TRADES: Record<string, string[]> = {
  handyman: ["handyman"],
  drywall: ["drywall"],
  mounting: ["tv_mounting", "furniture_assembly"],
  "garage-doors": ["garage_door"],
  appliance: ["appliance_repair"],
};

const MAX_APPLICATIONS_PER_PHONE_PER_DAY = 3;
const MAX_ZIPS = 50;

function originAllowed(origin: string | null): boolean {
  return !!origin && (ALLOWED_ORIGINS.has(origin) || /^http:\/\/localhost(:\d+)?$/.test(origin));
}

function corsHeaders(origin: string | null): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": originAllowed(origin) ? origin! : "https://handymatch-us.github.io",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Vary": "Origin",
  };
}

function reply(status: number, body: unknown, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
  });
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

// US phone numbers only: returns +1XXXXXXXXXX, or null if invalid.
function normalizePhone(value: string): string | null {
  let digits = value.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  if (digits.length !== 10 || /^[01]/.test(digits)) return null;
  return "+1" + digits;
}

// "94110, 94112 94114" -> ["94110","94112","94114"], or null if any entry is bad.
function parseZips(value: string): string[] | null {
  const parts = value.split(/[\s,;]+/).filter(Boolean);
  if (!parts.length || parts.length > MAX_ZIPS) return null;
  if (!parts.every((z) => /^[0-9]{5}$/.test(z))) return null;
  return [...new Set(parts)];
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (req.method !== "POST") return reply(405, { error: "Use POST" }, origin);
  if (!originAllowed(origin)) return reply(403, { error: "Not allowed" }, origin);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return reply(400, { error: "Invalid request" }, origin);
  }

  // Hidden field that people never see; bots tend to fill it in.
  if (text(body.website, 200) !== "") return reply(200, { ok: true }, origin);

  const businessName = text(body.business, 160);
  const contactName = text(body.name, 120);
  const phone = normalizePhone(text(body.phone, 30));
  const email = text(body.email, 200).toLowerCase();
  const zips = parseZips(text(body.zips, 1000));
  const license = text(body.license, 60) || null;
  const termsText = text(body.terms_text, 2000);
  const source = text(body.source, 100) || null;

  const rawTrades = Array.isArray(body.trades) ? body.trades : [];
  const trades = [...new Set(rawTrades.flatMap((t) => TRADES[text(t, 40)] ?? []))];

  const problems: string[] = [];
  if (businessName.length < 2) problems.push("business");
  if (contactName.length < 2) problems.push("name");
  if (!phone) problems.push("phone");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) problems.push("email");
  if (!trades.length) problems.push("trades");
  if (!zips) problems.push("zips");
  if (termsText.length < 20 || body.terms !== true) problems.push("terms");
  if (problems.length) return reply(422, { error: "Please check these fields", fields: problems }, origin);

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || null;
  const userAgent = text(req.headers.get("user-agent"), 500) || null;

  try {
    const [{ n }] = await sql`
      select count(*)::int as n from handymatch.pro_applications
      where phone = ${phone} and created_at >= now() - interval '24 hours'`;
    if (n >= MAX_APPLICATIONS_PER_PHONE_PER_DAY) {
      return reply(429, { error: "We already have your sign-up. We’ll text you soon." }, origin);
    }

    const [application] = await sql`
      insert into handymatch.pro_applications
        (business_name, contact_name, phone, email, trades, zip_codes, license_number, source,
         terms_text, terms_ip, terms_user_agent)
      values
        (${businessName}, ${contactName}, ${phone}, ${email},
         ${trades}::text[]::handymatch.service_type[], ${zips}::text[], ${license}, ${source},
         ${termsText}, ${ip}::inet, ${userAgent})
      returning id`;

    return reply(201, { ok: true, application_id: application.id }, origin);
  } catch (e) {
    console.error("submit-pro-signup failed", e);
    return reply(500, { error: "Something went wrong. Please call us." }, origin);
  }
});
