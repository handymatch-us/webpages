// House report: one address -> RentCast property record + FEMA flood zone, saved in
// private.property_reports, then assembled by private.build_home_report().
// Database access goes through server-only RPCs (public.hr_*), called with the service role key.
//
// RentCast is paid and capped per month (private.take_rentcast_request), so:
//  - saved records are reused for 180 days;
//  - only signed-in members (or the server's load key) can trigger a new RentCast call;
//  - visitors get saved reports only.
// Owner names and mailing addresses from RentCast are dropped before saving.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

const URL_ = Deno.env.get('SUPABASE_URL')!;
const db = createClient(URL_, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const auth = createClient(URL_, Deno.env.get('SUPABASE_ANON_KEY')!, { auth: { persistSession: false } });
const KEY = Deno.env.get('RENTCAST_API_KEY') || '';
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, apikey, content-type, x-client-info, x-load-key',
  'access-control-allow-methods': 'POST, OPTIONS',
};
const FEMA = 'https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer/28/query';
const log = (...a: unknown[]) => console.log('home-report', ...a);

async function rpc<T = any>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`${fn}: ${error.message}`);
  return data as T;
}

async function fetchRecord(address: string) {
  const u = new URL('https://api.rentcast.io/v1/properties');
  u.searchParams.set('address', address);
  u.searchParams.set('limit', '1');
  const r = await fetch(u, { headers: { 'X-Api-Key': KEY, accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
  log('rentcast status', r.status);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`RentCast ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const rows = await r.json();
  return Array.isArray(rows) ? (rows[0] ?? null) : rows;
}

async function fetchFlood(lat: number, lon: number) {
  const u = new URL(FEMA);
  u.searchParams.set('geometry', `${lon},${lat}`);
  u.searchParams.set('geometryType', 'esriGeometryPoint');
  u.searchParams.set('inSR', '4326');
  u.searchParams.set('spatialRel', 'esriSpatialRelIntersects');
  u.searchParams.set('outFields', '*'); // keep every field FEMA returns (free)
  u.searchParams.set('returnGeometry', 'false');
  u.searchParams.set('f', 'json');
  const r = await fetch(u, { signal: AbortSignal.timeout(20_000) });
  log('fema status', r.status);
  if (!r.ok) throw new Error(`FEMA ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`FEMA ${j.error.message || 'error'}`);
  // Several polygons can overlap a point; the highest-risk one wins.
  const feats = (j.features || []).map((f: any) => f.attributes || {});
  feats.sort((a: any, b: any) => (b.SFHA_TF === 'T' ? 1 : 0) - (a.SFHA_TF === 'T' ? 1 : 0));
  const a = feats[0];
  return a
    ? { zone: a.FLD_ZONE ?? null, subtype: a.ZONE_SUBTY ?? null, sfha: a.SFHA_TF ?? null,
        bfe: a.STATIC_BFE != null && a.STATIC_BFE > -9000 ? a.STATIC_BFE : null, // base flood elevation, feet
        attributes: a, polygons: feats.length }
    : { zone: null, polygons: 0 };
}

// California earthquake and wildfire hazard maps (free, no key). Each check fails on its own.
const CGS = 'https://services2.arcgis.com/zr3KAIbsRSUyARHG/ArcGIS/rest/services';
const CAGIS = 'https://services.gis.ca.gov/arcgis/rest/services/GeoscientificInformation/Fault_Lines/MapServer';
const FHSZ = 'https://services3.arcgis.com/i2dkYWmb4wHvYPda/ArcGIS/rest/services/FHSZ_2025/FeatureServer/0/query';

async function pointQuery(url: string, lat: number, lon: number, outFields = '*', miles?: number) {
  const u = new URL(url);
  u.searchParams.set('geometry', `${lon},${lat}`);
  u.searchParams.set('geometryType', 'esriGeometryPoint');
  u.searchParams.set('inSR', '4326');
  u.searchParams.set('spatialRel', 'esriSpatialRelIntersects');
  u.searchParams.set('outFields', outFields);
  u.searchParams.set('returnGeometry', 'false');
  u.searchParams.set('f', 'json');
  if (miles) { u.searchParams.set('distance', String(miles)); u.searchParams.set('units', 'esriSRUnit_StatuteMile'); }
  const r = await fetch(u, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`${u.host} ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`${u.host} ${j.error.message || 'error'}`);
  return (j.features || []).map((f: any) => f.attributes || {});
}

// Nationwide (free, no key): FEMA National Risk Index by census tract, USGS seismic design values,
// US Forest Service Wildfire Hazard Potential.
const NRI = 'https://services.arcgis.com/XG15cJAlne2vxtgt/ArcGIS/rest/services/NRI_CensusTracts_Prod_v1181_view/FeatureServer/0/query';
const WHP = 'https://imagery.geoplatform.gov/iipp/rest/services/Fire_Aviation/USFS_EDW_RMRS_WildfireHazardPotentialClassified/ImageServer/identify';
const NRI_HAZARDS: Record<string, string> = {
  AVLN: 'Avalanche', CFLD: 'Coastal flooding', CWAV: 'Cold wave', DRGT: 'Drought', ERQK: 'Earthquake', HAIL: 'Hail',
  HWAV: 'Heat wave', HRCN: 'Hurricane', ISTM: 'Ice storm', LNDS: 'Landslide', LTNG: 'Lightning', RFLD: 'River flooding',
  SWND: 'Strong wind', TRND: 'Tornado', TSUN: 'Tsunami', VLCN: 'Volcanic activity', WFIR: 'Wildfire', WNTW: 'Winter weather',
};
const WHP_CLASS: Record<string, string> = { '1': 'Very low', '2': 'Low', '3': 'Moderate', '4': 'High', '5': 'Very high', '6': 'Non-burnable', '7': 'Water' };

async function getJson(url: string) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`${new URL(url).host} ${j.error.message || 'error'}`);
  return j;
}

async function nri(lat: number, lon: number) {
  // Expected-annual-loss ratings only; the NRI "risk" ratings include social vulnerability (demographics).
  const fields = ['TRACTFIPS', 'COUNTY', 'STATE', ...Object.keys(NRI_HAZARDS).map((k) => `${k}_EALR`)].join(',');
  const [a] = await pointQuery(NRI, lat, lon, fields);
  if (!a) return null;
  const eal: Record<string, string> = {};
  for (const [k, name] of Object.entries(NRI_HAZARDS)) {
    const v = a[`${k}_EALR`];
    if (v && !/not applicable|no expected|no rating|insufficient/i.test(v)) eal[name] = v;
  }
  return { tract: a.TRACTFIPS ?? null, county: a.COUNTY ?? null, state: a.STATE ?? null, eal };
}

async function usgs(lat: number, lon: number) {
  const j = await getJson(`https://earthquake.usgs.gov/ws/designmaps/asce7-22.json?latitude=${lat}&longitude=${lon}&riskCategory=II&siteClass=Default&title=LocalConnect`);
  const d = j?.response?.data || {};
  return { sdc: d.sdc ?? null, pgam: d.pgam ?? null, ss: d.ss ?? null, s1: d.s1 ?? null, sds: d.sds ?? null };
}

async function whp(lat: number, lon: number) {
  const g = encodeURIComponent(JSON.stringify({ x: lon, y: lat, spatialReference: { wkid: 4326 } }));
  const j = await getJson(`${WHP}?geometry=${g}&geometryType=esriGeometryPoint&returnGeometry=false&returnCatalogItems=false&f=json`);
  const v = j?.value != null ? String(j.value) : null;
  return v && WHP_CLASS[v] ? { value: v, class: WHP_CLASS[v] } : null;
}

async function fetchHazards(lat: number, lon: number, state: string | null) {
  const inCA = (state || '').toUpperCase() === 'CA';
  const none = Promise.resolve(null);
  const jobs = [
    nri(lat, lon), usgs(lat, lon), whp(lat, lon),
    inCA ? pointQuery(`${CGS}/CGS_Liquefaction_Zones/FeatureServer/0/query`, lat, lon) : none,
    inCA ? pointQuery(`${CGS}/CGS_Landslide_Zones/FeatureServer/0/query`, lat, lon) : none,
    inCA ? pointQuery(`${CAGIS}/4/query`, lat, lon) : none,
    inCA ? pointQuery(`${CAGIS}/1/query`, lat, lon, 'NAME,AGE', 3) : none,
    inCA ? pointQuery(FHSZ, lat, lon) : none,
  ] as Promise<any>[];
  const res = await Promise.allSettled(jobs);
  for (const p of res) if (p.status === 'rejected') console.error('home-report hazard', String(p.reason));
  const [N, U, H, L, S, E, F, W] = res.map((p) => (p.status === 'fulfilled' ? p.value : null));
  const names = F ? [...new Map(F.map((a: any) => [a.NAME, { name: a.NAME, age: a.AGE }])).values()] : null;
  const rank = (c: string) => /very high/i.test(c) ? 3 : /high/i.test(c) ? 2 : /moderate/i.test(c) ? 1 : 0;
  const fireClass = W && W.length ? W.map((a: any) => a.Hazard_Class).sort((a: string, b: string) => rank(b) - rank(a))[0] : null;
  return {
    v: 2, ca: inCA,
    nri: N,
    quake: {
      usgs: U,
      liquefaction: L ? L.length > 0 : null,
      landslide: S ? S.length > 0 : null,
      fault_zone: E && E.length ? (E[0].FAULT_ZONE || E[0].Zone_Name || 'yes') : null,
      faults_3mi: names,
      report_link: (S && S[0]?.REPORTLINK) || (L && L[0]?.REPORTLINK) || null,
      raw: inCA ? { liquefaction: L, landslide: S, fault_zone: E } : null,
    },
    fire: { class: fireClass, map: inCA ? 'CAL FIRE Fire Hazard Severity Zones (2025, local areas)' : null, raw: W, whp: H },
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const json = (b: unknown, status = 200) =>
    new Response(JSON.stringify(b), { status, headers: { ...CORS, 'content-type': 'application/json' } });
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);

  const body = await req.json().catch(() => ({}));
  const address = String(body.address || '').trim().slice(0, 200);
  if (address.length < 6 || !/\d/.test(address)) return json({ error: 'address', message: 'Enter a full street address.' }, 422);

  try {
    // Who may spend a RentCast request: the server (load key) or a signed-in member.
    let canSpend = false;
    const svcKey = req.headers.get('x-load-key');
    if (svcKey) {
      if (!(await rpc<boolean>('hr_check_key', { p_key: svcKey }))) return json({ error: 'forbidden' }, 403);
      canSpend = true;
    } else {
      const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
      if (token) {
        const { data: u } = await auth.auth.getUser(token);
        canSpend = !!u?.user;
      }
    }

    let row = await rpc<any>('hr_find', { p_address: address });
    log('found', row.has_record, row.fresh, 'canSpend', canSpend);

    if (!row.has_record || !row.fresh) {
      if (!canSpend) {
        if (row.has_record) return json({ ok: true, cached: true, stale: true, report: await rpc('hr_build', { p_key: row.key }) });
        return json({ error: 'signin', message: 'Sign in to look up a new address.' }, 401);
      }
      if (!KEY) return json({ error: 'config', message: 'Property data is not set up yet.' }, 503);
      if (!(await rpc<boolean>('hr_take_budget'))) {
        return json({ error: 'budget', message: 'Monthly property lookups are used up. Try again next month.' }, 429);
      }
      let rec;
      try { rec = await fetchRecord(address); }
      catch (e) {
        await rpc('hr_refund_budget'); // a failed call shouldn't use up the month's budget
        console.error('home-report rentcast', String(e));
        return json({ error: 'upstream', message: 'Property data is unavailable right now.' }, 502);
      }
      if (!rec) return json({ error: 'notfound', message: 'No property record found for that address.' }, 404);
      const saved = await rpc<any>('hr_save_record', { p_key: row.key, p_address: address, p_record: rec });
      row = { ...row, ...saved };
    }

    if (!row.flood_fresh && row.lat != null && row.lon != null) {
      try { await rpc('hr_save_flood', { p_key: row.key, p_flood: await fetchFlood(row.lat, row.lon) }); }
      catch (e) { console.error('home-report fema', String(e)); } // report still works without it
    }

    if (!row.hazards_fresh && row.lat != null && row.lon != null) {
      try { await rpc('hr_save_hazards', { p_key: row.key, p_hazards: await fetchHazards(row.lat, row.lon, row.state ?? null) }); }
      catch (e) { console.error('home-report hazards', String(e)); }
    }

    const report = await rpc('hr_build', { p_key: row.key });
    return json({ ok: true, report });
  } catch (e) {
    console.error('home-report', String(e));
    return json({ error: 'server', message: 'Something went wrong building the report.' }, 500);
  }
});
