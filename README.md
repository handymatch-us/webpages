# HandyMatch website

Static marketing site for HandyMatch (handymatch.us): a homeowner request page and a pro sign-up page. Plain HTML and CSS, no build step.

## Pages

| File | What it is |
| --- | --- |
| `index.html` | Homeowner homepage with the "request a pro" form |
| `pros.html` | Pro (contractor) landing page with pricing and sign-up form |
| `privacy.html`, `terms.html` | Placeholders for attorney-reviewed legal text |
| `assets/styles.css` | All styles (colors are CSS variables at the top) |
| `assets/site.js` | Small enhancements: service tiles pre-fill the form; sends both forms to Supabase |

## Preview locally

Open `index.html` in a browser, or run `python3 -m http.server` in this folder and visit http://localhost:8000.

## Publish with GitHub Pages

1. In the repo, go to **Settings → Pages**.
2. Under **Build and deployment**, choose **Deploy from a branch**, branch `main`, folder `/ (root)`, and save.
3. The site appears at `https://handymatch-us.github.io/webpages/` within a minute or two.

To use handymatch.us instead, enter it under **Custom domain** on the same page and add the DNS records GitHub shows you at your domain registrar.

## Before launch: placeholders to replace

Search the code for `[` and `TODO`:

- `[CITY]`, `[YOUR PHONE]`, `[PRO SUPPORT PHONE]`, `[LEGAL ENTITY NAME]`, `[CITY, STATE]`
- Prices on `pros.html` (`[$35]`, `[$50]`, `[$65]`)
- The `tel:` link in the homepage header
- Both forms are live: the homeowner form posts to the Supabase function `submit-request`, the pro form to `submit-pro-signup`.
- Privacy policy and terms text, and the consent wording under the homeowner form (have a TCPA attorney review it)

## Database (Supabase)

HandyMatch shares the LocalConnect Supabase project (`zip-zcta`, ID `pipzvzxcfvsxyiwmqpyv`). Its tables live in their own `handymatch` schema, separate from LocalConnect's, and logins are shared between the two sites.

`supabase/schema.sql` creates the HandyMatch tables: homeowners, pros, requests (with TCPA consent proof), lead assignments (one pro per request), a ledger of charges and credits, credits, calls, pro documents, and a starting price list.

It is already applied to that project. To rebuild on a new project: Supabase dashboard → your project → **SQL Editor** → **New query** → paste the whole file → **Run**. Run it once.

The `handymatch` schema is not exposed through the Data API; the form functions below reach it with a direct database connection (`SUPABASE_DB_URL`, provided to every Edge Function).

Lead routing and credits go through the `assign_lead` and `issue_credit` functions, called from the server with the service role key. Row-level security lets each pro see only their own leads, balance and documents.

### Homeowner form → database

`supabase/functions/submit-request/index.ts` is a Supabase Edge Function that receives the homeowner form, checks the fields (service, name, 5-digit ZIP, US mobile number, consent), blocks other websites and simple spam bots, limits each phone number to 5 requests a day, and saves the homeowner and request (with consent text, time, IP and browser) in the `handymatch` schema. Requests arrive with status `new`.

### Pro form → database

`supabase/functions/submit-pro-signup/index.ts` receives the pro sign-up form with the same protections (allowed sites only, spam trap, 3 sign-ups per phone a day). It checks business and contact name, US mobile number, email, at least one trade and 1–50 five-digit ZIP codes, and saves an application in `pro_applications` with status `new`, plus the terms text, time, IP and browser. A pro can't be created straight from the form because every row in `pros` needs a login; review the application, create the pro's account, then set the application's status to `approved` and fill in `pro_id`.

The form's "Mounting and assembly" box covers both `tv_mounting` and `furniture_assembly`.

If you move the site to another domain, add it to `ALLOWED_ORIGINS` in both function files and redeploy.
