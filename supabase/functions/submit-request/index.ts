// HandyMatch: receives the homeowner request form and saves it.
// Runs in the shared LocalConnect project; HandyMatch data lives in the
// separate `handymatch` schema, reached with a direct database connection.
//
// Public endpoint (no login), so it validates everything itself:
// allowed website origins only, a hidden spam field, strict field checks,
// and a per-phone limit.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });

const ALLOWED_ORIGINS = new Set([
  "https://handymatch-us.github.io",
  "https://handymatch.us",
  "https://www.handymatch.us",
]);

const SERVICES: Record<string, string> = {
  "General handyman repairs": "handyman",
  "TV and shelf mounting": "tv_mounting",
  "Drywall repair": "drywall",
  "Furniture assembly": "furniture_assembly",
  "Garage door repair": "garage_door",
  "Appliance repair": "appliance_repair",
};

const TIMINGS: Record<string, string> = {
  "As soon as possible": "asap",
  "This week": "this_week",
  "Flexible": "flexible",
};

const MAX_REQUESTS_PER_PHONE_PER_DAY = 5;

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

  const service = SERVICES[text(body.service, 100)];
  const timing = TIMINGS[text(body.timing, 100)] ?? "flexible";
  const name = text(body.name, 120);
  const zip = text(body.zip, 10);
  const phone = normalizePhone(text(body.phone, 30));
  const details = text(body.details, 2000);
  const consentText = text(body.consent_text, 2000);
  const source = text(body.source, 100) || null;

  const problems: string[] = [];
  if (!service) problems.push("service");
  if (name.length < 2) problems.push("name");
  if (!/^[0-9]{5}$/.test(zip)) problems.push("zip");
  if (!phone) problems.push("phone");
  if (consentText.length < 40 || body.consent !== true) problems.push("consent");
  if (problems.length) return reply(422, { error: "Please check these fields", fields: problems }, origin);

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || null;
  const userAgent = text(req.headers.get("user-agent"), 500) || null;

  try {
    const result = await sql.begin(async (tx) => {
      const existing = await tx`
        select id from handymatch.homeowners where phone = ${phone} order by created_at limit 1`;
      let homeownerId = existing[0]?.id as string | undefined;

      if (homeownerId) {
        const [{ n }] = await tx`
          select count(*)::int as n from handymatch.requests
          where homeowner_id = ${homeownerId} and created_at >= now() - interval '24 hours'`;
        if (n >= MAX_REQUESTS_PER_PHONE_PER_DAY) return { limited: true };
        await tx`update handymatch.homeowners set name = ${name}, zip = ${zip} where id = ${homeownerId}`;
      } else {
        const [created] = await tx`
          insert into handymatch.homeowners (name, phone, zip) values (${name}, ${phone}, ${zip}) returning id`;
        homeownerId = created.id;
      }

      const [request] = await tx`
        insert into handymatch.requests
          (homeowner_id, service, details, zip, timing, status, source, consent_text, consent_ip, consent_user_agent)
        values
          (${homeownerId}, ${service}::handymatch.service_type, ${details || null}, ${zip},
           ${timing}::handymatch.request_timing, 'new', ${source}, ${consentText}, ${ip}::inet, ${userAgent})
        returning id`;
      return { id: request.id as string };
    });

    if ("limited" in result) {
      return reply(429, { error: "We already have your requests. A pro will be in touch." }, origin);
    }
    return reply(201, { ok: true, request_id: result.id }, origin);
  } catch (e) {
    console.error("submit-request failed", e);
    return reply(500, { error: "Something went wrong. Please call us." }, origin);
  }
});
