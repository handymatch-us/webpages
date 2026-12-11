-- =====================================================================
-- HandyMatch database schema (Supabase / PostgreSQL)
--
-- HandyMatch shares the LocalConnect Supabase project (zip-zcta,
-- pipzvzxcfvsxyiwmqpyv). Its data lives in its own `handymatch` schema so
-- it stays separate from LocalConnect's tables. Logins (auth.users) are
-- shared between the two sites.
--
-- This file is already applied to that project. To rebuild on a new
-- project: Supabase dashboard -> SQL Editor -> paste this whole file -> Run.
-- Money is stored in cents (integers) to avoid rounding errors.
--
-- The `handymatch` schema is not exposed through the Data API. The website
-- forms go through the server functions in supabase/functions, which use a
-- direct database connection (SUPABASE_DB_URL).
-- =====================================================================

create schema handymatch;

-- ---------------------------------------------------------------------
-- 1. Fixed lists (enums)
-- ---------------------------------------------------------------------
create type handymatch.service_type as enum (
  'handyman', 'tv_mounting', 'drywall', 'furniture_assembly',
  'garage_door', 'appliance_repair'
);
create type handymatch.request_timing as enum ('asap', 'this_week', 'flexible');
create type handymatch.request_status as enum (
  'new',          -- just submitted
  'verified',     -- phone code confirmed, in service area, not a duplicate
  'assigned',     -- sent to one pro
  'unsold',       -- verified but no pro available
  'rejected'      -- failed verification
);
create type handymatch.pro_status as enum ('pending', 'active', 'paused', 'removed');
create type handymatch.check_status as enum ('not_required', 'pending', 'verified', 'failed');
create type handymatch.lead_product as enum ('form_lead', 'call', 'premium_call');
create type handymatch.assignment_status as enum ('new', 'contacted', 'won', 'lost', 'credited');
create type handymatch.ledger_kind as enum ('top_up', 'free_lead', 'lead_charge', 'credit', 'adjustment');
create type handymatch.credit_reason as enum (
  'wrong_number', 'out_of_area', 'wrong_trade', 'duplicate', 'unreachable_48h', 'goodwill'
);
create type handymatch.application_status as enum ('new', 'contacted', 'approved', 'rejected');

-- ---------------------------------------------------------------------
-- 2. Tables
-- ---------------------------------------------------------------------
create table handymatch.homeowners (
  id            uuid primary key default gen_random_uuid(),
  auth_user_id  uuid unique references auth.users(id) on delete set null,
  name          text not null,
  phone         text not null,
  email         text,
  zip           text not null check (zip ~ '^[0-9]{5}$'),
  created_at    timestamptz not null default now()
);
create index homeowners_phone_idx on handymatch.homeowners (phone);

create table handymatch.pros (
  id                  uuid primary key default gen_random_uuid(),
  auth_user_id        uuid not null unique references auth.users(id) on delete cascade,
  business_name       text not null,
  contact_name        text not null,
  phone               text not null,
  email               text not null,
  trades              handymatch.service_type[] not null default '{}',
  zip_codes           text[] not null default '{}',
  license_number      text,
  license_status      handymatch.check_status not null default 'pending',
  insurance_status    handymatch.check_status not null default 'pending',
  status              handymatch.pro_status not null default 'pending',
  weekly_budget_cents integer check (weekly_budget_cents >= 0),
  free_leads_left     integer not null default 3 check (free_leads_left >= 0),
  price_locked_until  date,
  created_at          timestamptz not null default now()
);
create index pros_zip_codes_idx on handymatch.pros using gin (zip_codes);
create index pros_trades_idx on handymatch.pros using gin (trades);

create table handymatch.price_list (
  id              uuid primary key default gen_random_uuid(),
  service         handymatch.service_type not null,
  product         handymatch.lead_product not null,
  price_cents     integer not null check (price_cents > 0),
  effective_from  date not null default current_date,
  unique (service, product, effective_from)
);

create table handymatch.requests (
  id                  uuid primary key default gen_random_uuid(),
  homeowner_id        uuid not null references handymatch.homeowners(id) on delete restrict,
  service             handymatch.service_type not null,
  details             text,
  zip                 text not null check (zip ~ '^[0-9]{5}$'),
  timing              handymatch.request_timing not null default 'flexible',
  status              handymatch.request_status not null default 'new',
  phone_verified_at   timestamptz,
  source              text,
  consent_text        text not null,
  consent_at          timestamptz not null default now(),
  consent_ip          inet,
  consent_user_agent  text,
  consent_certificate text,
  created_at          timestamptz not null default now()
);
create index requests_homeowner_idx on handymatch.requests (homeowner_id);
create index requests_status_idx on handymatch.requests (status, created_at desc);

create table handymatch.lead_assignments (
  id            uuid primary key default gen_random_uuid(),
  request_id    uuid not null unique references handymatch.requests(id) on delete restrict,
  pro_id        uuid not null references handymatch.pros(id) on delete restrict,
  product       handymatch.lead_product not null default 'form_lead',
  price_cents   integer not null check (price_cents >= 0),
  status        handymatch.assignment_status not null default 'new',
  assigned_at   timestamptz not null default now(),
  contacted_at  timestamptz,
  closed_at     timestamptz
);
create index lead_assignments_pro_idx on handymatch.lead_assignments (pro_id, assigned_at desc);

create table handymatch.credits (
  id                  uuid primary key default gen_random_uuid(),
  lead_assignment_id  uuid not null unique references handymatch.lead_assignments(id) on delete restrict,
  reason              handymatch.credit_reason not null,
  automatic           boolean not null default true,
  note                text,
  created_at          timestamptz not null default now()
);

create table handymatch.ledger_entries (
  id                  uuid primary key default gen_random_uuid(),
  pro_id              uuid not null references handymatch.pros(id) on delete restrict,
  kind                handymatch.ledger_kind not null,
  amount_cents        integer not null,
  lead_assignment_id  uuid references handymatch.lead_assignments(id) on delete restrict,
  credit_id           uuid unique references handymatch.credits(id) on delete restrict,
  payment_reference   text unique,
  note                text,
  created_at          timestamptz not null default now(),
  constraint ledger_sign_matches_kind check (
    (kind = 'top_up' and amount_cents > 0) or
    (kind = 'credit' and amount_cents > 0) or
    (kind = 'lead_charge' and amount_cents < 0) or
    (kind = 'free_lead' and amount_cents = 0) or
    kind = 'adjustment')
);
create index ledger_entries_pro_idx on handymatch.ledger_entries (pro_id, created_at desc);
create unique index ledger_one_charge_per_lead on handymatch.ledger_entries (lead_assignment_id)
  where kind in ('lead_charge', 'free_lead');

create table handymatch.calls (
  id                  uuid primary key default gen_random_uuid(),
  provider_call_id    text not null unique,
  pro_id              uuid references handymatch.pros(id) on delete restrict,
  request_id          uuid references handymatch.requests(id) on delete set null,
  lead_assignment_id  uuid references handymatch.lead_assignments(id) on delete set null,
  tracking_number     text,
  caller_phone        text,
  started_at          timestamptz not null,
  duration_seconds    integer not null default 0 check (duration_seconds >= 0),
  billable            boolean generated always as (duration_seconds >= 60) stored,
  recording_url       text,
  created_at          timestamptz not null default now()
);
create index calls_pro_idx on handymatch.calls (pro_id, started_at desc);

create table handymatch.pro_documents (
  id            uuid primary key default gen_random_uuid(),
  pro_id        uuid not null references handymatch.pros(id) on delete cascade,
  kind          text not null check (kind in ('license', 'insurance', 'other')),
  storage_path  text not null,
  expires_on    date,
  status        handymatch.check_status not null default 'pending',
  uploaded_at   timestamptz not null default now()
);

-- Pro sign-up applications (from the pros.html form). The public form can't
-- create a row in handymatch.pros (that needs a login), so sign-ups land
-- here. Review each one, create the pro's login and pros row, then set
-- status = 'approved' and pro_id.
create table handymatch.pro_applications (
  id                uuid primary key default gen_random_uuid(),
  business_name     text not null,
  contact_name      text not null,
  phone             text not null,
  email             text not null,
  trades            handymatch.service_type[] not null check (cardinality(trades) > 0),
  zip_codes         text[] not null check (cardinality(zip_codes) between 1 and 50),
  license_number    text,
  status            handymatch.application_status not null default 'new',
  pro_id            uuid references handymatch.pros(id),
  source            text,
  terms_text        text not null,
  terms_ip          inet,
  terms_user_agent  text,
  note              text,
  created_at        timestamptz not null default now()
);
create index pro_applications_status_idx on handymatch.pro_applications (status, created_at);
create index pro_applications_phone_created_idx on handymatch.pro_applications (phone, created_at);

-- Each pro's balance = sum of their ledger entries.
create view handymatch.pro_balances with (security_invoker = true) as
  select p.id as pro_id, coalesce(sum(l.amount_cents), 0)::integer as balance_cents
  from handymatch.pros p
  left join handymatch.ledger_entries l on l.pro_id = p.id
  group by p.id;

-- ---------------------------------------------------------------------
-- 3. Helpers used by the security rules
-- ---------------------------------------------------------------------
create function handymatch.current_pro_id() returns uuid
language sql stable security definer set search_path = '' as
$$ select id from handymatch.pros where auth_user_id = auth.uid() $$;

create function handymatch.current_homeowner_id() returns uuid
language sql stable security definer set search_path = '' as
$$ select id from handymatch.homeowners where auth_user_id = auth.uid() $$;

create function handymatch.pro_has_request(p_request_id uuid) returns boolean
language sql stable security definer set search_path = '' as
$$ select exists (select 1 from handymatch.lead_assignments
                  where request_id = p_request_id and pro_id = handymatch.current_pro_id()) $$;

create function handymatch.pro_has_homeowner(p_homeowner_id uuid) returns boolean
language sql stable security definer set search_path = '' as
$$ select exists (select 1 from handymatch.requests r
                  join handymatch.lead_assignments a on a.request_id = r.id
                  where r.homeowner_id = p_homeowner_id and a.pro_id = handymatch.current_pro_id()) $$;

-- ---------------------------------------------------------------------
-- 4. Row-level security
-- ---------------------------------------------------------------------
alter table handymatch.homeowners       enable row level security;
alter table handymatch.pros             enable row level security;
alter table handymatch.price_list       enable row level security;
alter table handymatch.requests         enable row level security;
alter table handymatch.lead_assignments enable row level security;
alter table handymatch.credits          enable row level security;
alter table handymatch.ledger_entries   enable row level security;
alter table handymatch.calls            enable row level security;
alter table handymatch.pro_documents    enable row level security;
alter table handymatch.pro_applications enable row level security;

create policy "pro updates own lead status" on handymatch.lead_assignments for update to authenticated
  using (pro_id = handymatch.current_pro_id()) with check (pro_id = handymatch.current_pro_id());
create policy "pro reads own leads" on handymatch.lead_assignments for select to authenticated
  using (pro_id = handymatch.current_pro_id());
create policy "pro updates own profile" on handymatch.pros for update to authenticated
  using (auth_user_id = auth.uid()) with check (auth_user_id = auth.uid());
create policy "pro reads own profile" on handymatch.pros for select to authenticated
  using (auth_user_id = auth.uid());
create policy "pros read prices" on handymatch.price_list for select to authenticated
  using (true);
create policy "homeowner reads own requests" on handymatch.requests for select to authenticated
  using (homeowner_id = handymatch.current_homeowner_id());
create policy "pro reads assigned requests" on handymatch.requests for select to authenticated
  using (handymatch.pro_has_request(id));
create policy "pro reads assigned homeowners" on handymatch.homeowners for select to authenticated
  using (handymatch.pro_has_homeowner(id));
create policy "homeowner reads own profile" on handymatch.homeowners for select to authenticated
  using (auth_user_id = auth.uid());
create policy "pro reads own ledger" on handymatch.ledger_entries for select to authenticated
  using (pro_id = handymatch.current_pro_id());
create policy "pro reads own credits" on handymatch.credits for select to authenticated
  using (exists (select 1 from handymatch.lead_assignments a
                 where a.id = credits.lead_assignment_id and a.pro_id = handymatch.current_pro_id()));
create policy "pro reads own calls" on handymatch.calls for select to authenticated
  using (pro_id = handymatch.current_pro_id());
create policy "pro reads own documents" on handymatch.pro_documents for select to authenticated
  using (pro_id = handymatch.current_pro_id());

-- ---------------------------------------------------------------------
-- 5. Lead assignment and credits (server only)
-- ---------------------------------------------------------------------
create function handymatch.assign_lead(
  p_request_id uuid, p_pro_id uuid, p_product handymatch.lead_product default 'form_lead')
returns uuid language plpgsql security definer set search_path = handymatch, public as $f$
declare
  v_request handymatch.requests; v_pro handymatch.pros;
  v_price integer; v_balance integer; v_assignment uuid;
begin
  select * into v_request from handymatch.requests where id = p_request_id for update;
  if not found then raise exception 'Request % not found', p_request_id; end if;
  if v_request.status <> 'verified' then
    raise exception 'Request % is %, only verified requests can be assigned', p_request_id, v_request.status;
  end if;

  select * into v_pro from handymatch.pros where id = p_pro_id for update;
  if not found or v_pro.status <> 'active' then raise exception 'Pro % is not active', p_pro_id; end if;

  select price_cents into v_price from handymatch.price_list
  where service = v_request.service and product = p_product and effective_from <= current_date
  order by effective_from desc limit 1;
  if v_price is null then raise exception 'No price set for % / %', v_request.service, p_product; end if;

  insert into handymatch.lead_assignments (request_id, pro_id, product, price_cents)
  values (p_request_id, p_pro_id, p_product, v_price) returning id into v_assignment;

  if v_pro.free_leads_left > 0 then
    update handymatch.pros set free_leads_left = free_leads_left - 1 where id = p_pro_id;
    insert into handymatch.ledger_entries (pro_id, kind, amount_cents, lead_assignment_id, note)
    values (p_pro_id, 'free_lead', 0, v_assignment, 'Free trial lead');
  else
    select balance_cents into v_balance from handymatch.pro_balances where pro_id = p_pro_id;
    if v_balance < v_price then
      raise exception 'Pro % balance (% cents) is below the lead price (% cents)', p_pro_id, v_balance, v_price;
    end if;
    insert into handymatch.ledger_entries (pro_id, kind, amount_cents, lead_assignment_id)
    values (p_pro_id, 'lead_charge', -v_price, v_assignment);
  end if;

  update handymatch.requests set status = 'assigned' where id = p_request_id;
  return v_assignment;
end $f$;

create function handymatch.issue_credit(
  p_assignment_id uuid, p_reason handymatch.credit_reason,
  p_automatic boolean default true, p_note text default null)
returns uuid language plpgsql security definer set search_path = handymatch, public as $f$
declare v_assignment handymatch.lead_assignments; v_charged integer; v_credit uuid;
begin
  select * into v_assignment from handymatch.lead_assignments where id = p_assignment_id for update;
  if not found then raise exception 'Assignment % not found', p_assignment_id; end if;

  select -amount_cents into v_charged from handymatch.ledger_entries
  where lead_assignment_id = p_assignment_id and kind = 'lead_charge';

  insert into handymatch.credits (lead_assignment_id, reason, automatic, note)
  values (p_assignment_id, p_reason, p_automatic, p_note) returning id into v_credit;

  if v_charged is not null and v_charged > 0 then
    insert into handymatch.ledger_entries (pro_id, kind, amount_cents, lead_assignment_id, credit_id, note)
    values (v_assignment.pro_id, 'credit', v_charged, p_assignment_id, v_credit, p_reason::text);
  end if;

  update handymatch.lead_assignments set status = 'credited' where id = p_assignment_id;
  return v_credit;
end $f$;

-- ---------------------------------------------------------------------
-- 6. Access
-- ---------------------------------------------------------------------
-- Signed-in users can read; row-level security limits them to their own rows.
-- The public (anon) gets nothing: the website forms go through the server functions.
revoke all on schema handymatch from public;
grant usage on schema handymatch to authenticated, service_role;
grant select on handymatch.homeowners, handymatch.pros, handymatch.price_list, handymatch.requests,
  handymatch.lead_assignments, handymatch.credits, handymatch.ledger_entries, handymatch.calls,
  handymatch.pro_documents, handymatch.pro_balances to authenticated;
grant update on handymatch.pros, handymatch.lead_assignments to authenticated;
grant all on all tables in schema handymatch to service_role;
revoke execute on all functions in schema handymatch from public, anon, authenticated;
grant execute on function handymatch.current_pro_id(), handymatch.current_homeowner_id(),
  handymatch.pro_has_request(uuid), handymatch.pro_has_homeowner(uuid) to authenticated;
grant execute on all functions in schema handymatch to service_role;

-- ---------------------------------------------------------------------
-- 7. Starting prices (placeholders from the business plan; edit freely)
-- ---------------------------------------------------------------------
insert into handymatch.price_list (service, product, price_cents) values
  ('handyman',           'form_lead',    3500),
  ('tv_mounting',        'form_lead',    3500),
  ('drywall',            'form_lead',    3500),
  ('furniture_assembly', 'form_lead',    3500),
  ('handyman',           'call',         5000),
  ('tv_mounting',        'call',         5000),
  ('drywall',            'call',         5000),
  ('furniture_assembly', 'call',         5000),
  ('garage_door',        'premium_call', 6500),
  ('appliance_repair',   'premium_call', 6500);
