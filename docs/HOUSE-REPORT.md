# House report: handover guide

A property report for any US address: county records, price check against the ZIP, natural hazards, nearby places, a monthly cost calculator, a hazard map, and an AI photo check that grades the home's visible condition. Built December 10, 2026.

## Where it lives

| Piece | Location |
|---|---|
| Test page | https://handymatch-us.github.io/webpages/lab/house-report.html (code: `lab/house-report.html`) |
| Server functions | Supabase project **zip-zcta** (`pipzvzxcfvsxyiwmqpyv`), shared by LocalConnect and HandyMatch. Code copies: `supabase/functions/home-report`, `supabase/functions/home-photos` |
| Database | Same project, `private` schema (not exposed through the API). Read through server-only functions. |
| Secrets | Supabase → Edge Functions → Secrets: `RENTCAST_API_KEY`, `ANTHROPIC_API_KEY`. Never put keys in pages or in this repo. The page only uses the public (publishable) key. |

The test page is marked `noindex`. Anyone with the link can open it, but new lookups and photo checks need a LocalConnect sign-in.

## How it fits together

```
Browser (lab/house-report.html, signed in with Supabase auth)
  ├─ POST /functions/v1/home-report  { address }
  │     ├─ saved report? reuse it (RentCast record kept 180 days, hazards 365 days)
  │     ├─ else, signed-in only: RentCast /v1/properties (1 paid request, monthly cap)
  │     ├─ FEMA flood zone, FEMA National Risk Index, USGS shaking, US Forest Service wildfire
  │     ├─ California only: CGS fault/landslide/liquefaction zones, CAL FIRE hazard zones
  │     └─ private.build_home_report(key) → JSON report
  └─ POST /functions/v1/home-photos  { address, consent, consent_text, photos[] }
        ├─ photos saved to private bucket "home-photos"
        ├─ Claude (claude-sonnet-5-5) grades visible condition with a fixed checklist
        └─ score saved → fills the condition part of the home score
```

## Data sources (all free except RentCast and Claude)

| Data | Source | Notes |
|---|---|---|
| Beds, baths, size, year built, features, tax and sale history | RentCast property records | Paid. Shared cap of 45 requests a month (`private.app_settings.rentcast_monthly_limit`). Owner names and mailing addresses are dropped before saving. |
| ZIP price stats | Saved RentCast sale listings (`private.home_listings_cache`, `private.listing_details`) | Rebuilt nightly. Comparisons need at least 5 listings with square footage. |
| Flood zone | FEMA National Flood Hazard Layer | Nationwide. |
| Storm-type hazards | FEMA National Risk Index, census tract | **Expected annual loss ratings only.** The NRI "risk" ratings mix in social vulnerability (demographic data) and are deliberately not used. |
| Earthquake shaking | USGS design maps (ASCE 7-22) | Seismic design category A to F. |
| Wildfire | US Forest Service Wildfire Hazard Potential | Nationwide, 270 m. |
| California extras | CGS fault, landslide and liquefaction zones; CAL FIRE 2025 hazard zones | Informational, not an official disclosure. |
| Nearby places | LocalConnect business directory (`public.businesses`) | Within 1 mile. |
| Photo condition | Claude vision | Grades only what is visible; not an inspection. |

## Home score (0 to 100, higher is better)

| Part | Weight | How |
|---|---|---|
| Condition | 45% | Photo check: area grades (Excellent 100 to Very Poor 15), roof and systems weighted double, minus 5 per "fix now" repair (max 20). Score is computed on the server, not by the model. |
| Age and systems | 35% | Year built bands. |
| Natural hazards | 20% | The worst of flood, wildfire, earthquake and FEMA storm-type ratings. Heat, cold and drought are listed but do not lower the score. |

Missing parts are left out and the rest reweighted; the report then says "partial score".

## API

### `home-report`
`POST { "address": "716 Gelston Pl, El Cerrito, CA 94530" }`, with `Authorization: Bearer <user access token>` for new lookups.

Returns `{ ok, report }`. Main report fields: `address, zip, lat, lon, property, listing, value, tax_history, sale_history, flood, hazards, zip_market, places_within_1_mile, nearest (with lat/lon), condition, scores, highlights, sources`.

Errors: `signin` 401, `budget` 429 (monthly RentCast cap), `notfound` 404, `upstream` 502.

### `home-photos`
- Check photos: `POST { address, consent: true, consent_text, photos: [{ type: "image/jpeg", data: <base64>, label: <room> }] }`. Up to 12 photos, 1.5 MB each after the page shrinks them, 5 checks per member per day. Returns `{ ok, condition, report }`.
- View own photos: `POST { action: "photos", address }`. Returns 1-hour private links, only for the uploader or an admin.

Errors: `signin`, `consent`, `photos`, `noreport` (run the report first), `limit`, `not_a_home`, `unclear`, `config` (no Claude key).

## Database objects (Supabase, schema `private` unless noted)

| Object | Purpose |
|---|---|
| `zip_home_stats`, `zip_amenities` | ZIP market stats and place counts; rebuilt nightly by `refresh_zip_home_stats()` (cron `zip-home-stats`). |
| `property_reports` | One row per looked-up house: RentCast record, flood, hazards. |
| `listing_details`, `listing_price_log` | Full RentCast listing records and daily prices (for price cuts). |
| `home_photo_sets` + bucket `home-photos` | Uploaded photo sets and their grading. |
| `build_home_report(key)` | Assembles the report JSON. Scoring helpers: `age_score`, `flood_score`, `fire_score`, `quake_score`, `nri_score`, `grade_points`. |
| `public.hr_*`, `public.hp_*` | Server-only wrappers the functions call with the service role key. Not callable by visitors. |
| `public.zip_home_profile(zip)` | Public read of one ZIP's market stats and places. |

The full change history is in the project's Supabase migrations (`supabase db pull` with project access).

## Rules we decided on

- **No crime data, no demographics.** Fair housing: no safety grades, no neighborhood judgments.
- **Photos only with permission**, uploaded by a signed-in member who confirms the right to share. Never scraped from listing sites. Location data is stripped in the browser before upload.
- **Paid calls only for signed-in members**, with monthly and daily caps.
- **Everything labelled** as estimates, not an appraisal, inspection or official disclosure.

## Ideas to build next

- Put the page on localconnect.site (beta site first).
- Turn "Get a quote" repairs into prefilled HandyMatch requests (trade, ZIP, description).
- Building permits for cities with open data (San Francisco has full history).
- Compare two or three homes side by side.
- Rent estimate and price history from RentCast for investors (each is a paid request).
