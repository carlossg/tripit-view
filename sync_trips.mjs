#!/usr/bin/env node
/**
 * TripIt Trip Scraper & Incremental Sync
 *
 * Uses Playwright ONLY for initial login / session refresh (or endpoint discovery),
 * then switches to pure HTTP requests for all trip list & trip detail fetching.
 *
 * Usage:
 *   node tripit/sync_trips.mjs [options]
 *
 * Options:
 *   --full        Scrape all trips (upcoming + past) and backfill missing details
 *   --new-only    Only scrape newer trips until hitting already-synced trips
 *   --since DATE  Only process trips with start_date >= DATE (YYYY-MM-DD)
 *   --file PATH   Target JSON file (default: tripit/carlossanchez.json)
 *   --dry-run     Print changes without writing to the JSON file
 *   --discover    Force Playwright session & API endpoint discovery
 *   --help        Show this help message
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
try {
  process.loadEnvFile(path.join(ROOT_DIR, '.env'));
} catch {
  // .env is optional if already logged in via .browser_profile or env vars are set
}
const DEFAULT_DATA_FILE = path.join(__dirname, 'carlossanchez.json');
const SESSION_FILE = path.join(__dirname, '.session.json');
const BROWSER_PROFILE_DIR = path.join(__dirname, '.browser_profile');

const BASE_URL = 'https://www.tripit.com';
const DEFAULT_ENDPOINTS = {
  listTrips: null,
  tripDetail: null,
};

function parseCliArgs() {
  const { values } = parseArgs({
    options: {
      full: { type: 'boolean', default: false },
      'new-only': { type: 'boolean', default: false },
      since: { type: 'string' },
      file: { type: 'string', default: DEFAULT_DATA_FILE },
      'dry-run': { type: 'boolean', default: false },
      discover: { type: 'boolean', default: false },
      'auto-login': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  return values;
}

function printHelp() {
  console.log(`TripIt Trip Scraper & Incremental Sync

Usage:
  node tripit/sync_trips.mjs [options]

Options:
  --full        Scrape all trips (upcoming + past) and backfill missing details
  --new-only    Only scrape newer trips until hitting already-synced trips
  --since DATE  Only process trips with start_date >= DATE (YYYY-MM-DD)
  --file PATH   Target JSON file (default: tripit/carlossanchez.json)
  --dry-run     Show what would change without modifying the file
  --discover    Force Playwright login & API endpoint discovery
  -h, --help    Show this help message
`);
}

async function loadSession() {
  try {
    const raw = await fs.readFile(SESSION_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function saveSession(session) {
  await fs.writeFile(SESSION_FILE, JSON.stringify(session, null, 2), 'utf8');
}

function buildCookieHeader(cookies) {
  return cookies
    .filter((c) => c.domain.includes('tripit.com'))
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

function extractCsrfToken(cookies) {
  const csrfCookie = cookies.find(
    (c) => c.name === 'it_wa_csrf' || c.name === 'it_csrf' || c.name.toLowerCase().includes('csrf')
  );
  return csrfCookie ? csrfCookie.value : null;
}

/**
 * Launches Playwright with a persistent profile ONLY to obtain/refresh a valid
 * TripIt session and discover the internal JSON API endpoints used by the web app.
 */
async function refreshSessionViaPlaywright({ forceDiscover = false, autoLogin = false } = {}) {
  console.log('[Playwright] Launching browser for TripIt authentication...');
  const { chromium } = await import('playwright-extra');
  const stealth = (await import('puppeteer-extra-plugin-stealth')).default;
  chromium.use(stealth());

  const context = await chromium.launchPersistentContext(BROWSER_PROFILE_DIR, {
    channel: 'chrome',
    headless: false,
    viewport: { width: 1280, height: 860 },
  });

  const page = context.pages()[0] || (await context.newPage());
  const discovered = { ...DEFAULT_ENDPOINTS };
  const capturedHeaders = {};

  page.on('request', (req) => {
    const url = req.url();
    if (url.includes('tripit.com') && (url.includes('/api/') || url.includes('/v2/') || url.includes('/ws/'))) {
      const headers = req.headers();
      for (const [k, v] of Object.entries(headers)) {
        if (k.startsWith('x-tripit') || k.startsWith('x-csrf')) {
          capturedHeaders[k] = v;
        }
      }
    }
  });

  page.on('response', async (res) => {
    const url = res.url();
    const ct = res.headers()['content-type'] || '';
    if (!ct.includes('application/json') || res.status() !== 200) return;

    if (
      (url.includes('/trips') || url.includes('/list/trip')) &&
      !/\/trips\/[a-zA-Z0-9_-]+/.test(url) &&
      !discovered.listTrips
    ) {
      discovered.listTrips = url;
      console.log(`[Playwright] Discovered list endpoint: ${url}`);
    } else if (/\/trips\/[a-zA-Z0-9_-]+/.test(url) && !discovered.tripDetail) {
      discovered.tripDetail = url;
      console.log(`[Playwright] Discovered detail endpoint: ${url}`);
    }
  });

  await page.goto(`${BASE_URL}/account/login`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

  const acceptBtn = page.locator('a:has-text("Accept All Cookies"), button:has-text("Accept All Cookies")').first();
  if (await acceptBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
    await acceptBtn.click();
    await page.waitForTimeout(1000);
  }

  const isLoggedInUrl = (url) => {
    const s = String(url);
    return (
      s.includes('tripit.com') &&
      !s.includes('/account/login') &&
      !s.includes('/web/login') &&
      !s.includes('signin')
    );
  };

  if (!isLoggedInUrl(page.url())) {
    const username = process.env.TRIPIT_USERNAME;
    const password = process.env.TRIPIT_PASSWORD;

    if (autoLogin && username && password) {
      console.log('[Playwright] Auto-filling TripIt credentials from .env...');
      try {
        const emailInput = page.locator('#email_address, input[name="login_email_address"], input[type="email"]').first();
        await emailInput.waitFor({ state: 'visible', timeout: 10000 });
        await emailInput.click();
        await emailInput.pressSequentially(username, { delay: 35 });

        const passInput = page.locator('#password, input[name="login_password"], input[type="password"]').first();
        await passInput.waitFor({ state: 'visible', timeout: 10000 });
        await passInput.click();
        await passInput.pressSequentially(password, { delay: 35 });

        const rememberBox = page.locator('#remember-me-checkbox, input[name="remember_me"]').first();
        if (await rememberBox.isVisible().catch(() => false)) {
          await rememberBox.check().catch(() => {});
        }

        await page.waitForTimeout(500);
        const submitBtn = page.locator('button:has-text("Sign In"), button[type="submit"], input[type="submit"]').first();
        await submitBtn.click();
      } catch (err) {
        console.log(`[Playwright] Auto-login step did not complete automatically (${err.message}). Waiting for manual login...`);
      }
    } else {
      console.log('[Playwright] Please log in to TripIt in the opened browser window...');
    }

    await page.waitForURL(isLoggedInUrl, { timeout: 300_000 });
  }

  if (!page.url().includes('/app/trips')) {
    await page.goto(`${BASE_URL}/app/trips`, { waitUntil: 'domcontentloaded', timeout: 60000 });
  }

  // Give the SPA a moment to fire its initial trip list API call
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(2000);

  // If we still haven't discovered the detail endpoint and need to, click the first trip
  if ((forceDiscover || !discovered.tripDetail) && isLoggedInUrl(page.url())) {
    try {
      const firstTripLink = page.locator('a[href*="/app/trips/"]').first();
      if ((await firstTripLink.count()) > 0) {
        await firstTripLink.click();
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        await page.waitForTimeout(1500);
      }
    } catch {
      // Non-fatal; we have fallback endpoint patterns
    }
  }

  const cookies = await context.cookies();
  const userAgent = await page.evaluate(() => navigator.userAgent);

  await context.close();
  console.log('[Playwright] Browser closed. Switching to HTTP queries.');

  const session = {
    cookieHeader: buildCookieHeader(cookies),
    csrfToken: extractCsrfToken(cookies),
    userAgent,
    extraHeaders: capturedHeaders,
    endpoints: discovered,
    savedAt: new Date().toISOString(),
  };

  await saveSession(session);
  return session;
}

/**
 * Pure HTTP JSON fetcher using saved session cookies/headers.
 * Automatically refreshes via Playwright if the session is invalid/expired.
 */
async function tripitFetchJson(url, session, { allowRefresh = true } = {}) {
  const headers = {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent':
      session.userAgent ||
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Cookie: session.cookieHeader,
    Referer: `${BASE_URL}/app/trips`,
    Origin: BASE_URL,
    ...(session.extraHeaders || {}),
  };

  if (session.csrfToken) {
    headers['x-csrf-token-wa'] = session.csrfToken;
    headers['x-csrf-token'] = session.csrfToken;
  }

  const res = await fetch(url, {
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(20000),
  });

  if ((res.status === 401 || res.status === 403) && allowRefresh) {
    console.log(`[HTTP] Got ${res.status} for ${url}. Refreshing session via Playwright...`);
    const freshSession = await refreshSessionViaPlaywright({ autoLogin: false });
    Object.assign(session, freshSession);
    return tripitFetchJson(url, session, { allowRefresh: false });
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} for ${url}: ${body.slice(0, 200)}`);
  }

  return res.json();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Discovers or falls back to TripIt's internal/v1 list endpoints and fetches trips.
 */
async function fetchTripsList(session, { past = false, pageNum = 1, pageSize = 25 } = {}) {
  const url = `${BASE_URL}/api/v2/list/trip?exclude_types=weather&page_size=${pageSize}&past=${past}&should_sort_trips_by_date=true&traveler=true&trip_permission_filter=all&page_num=${pageNum}&isPast=${past}`;
  return tripitFetchJson(url, session);
}

async function fetchTripDetails(tripUuid, session) {
  if (!tripUuid) return null;
  const url = `${BASE_URL}/api/v2/get/trip?uuid=${encodeURIComponent(tripUuid)}&include_objects=true`;
  return tripitFetchJson(url, session);
}

/**
 * Normalizes TripIt API/web JSON into the { TripData, Objects } shape expected by carlossanchez.json.
 */
function normalizeTripListResponse(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.trips)) return data.trips;
  if (Array.isArray(data.Trips)) return data.Trips;
  if (data.Trip) return Array.isArray(data.Trip) ? data.Trip : [data.Trip];
  return [];
}

const OBJECT_COLLECTION_KEYS = [
  'AirObject',
  'LodgingObject',
  'CarObject',
  'RailObject',
  'CruiseObject',
  'RestaurantObject',
  'ActivityObject',
  'TransportObject',
  'ParkingObject',
  'NoteObject',
  'DirectionsObject',
  'MapObject',
];

function normalizeObject(item) {
  const copy = structuredClone(item);
  if (copy.Segment && !Array.isArray(copy.Segment)) {
    copy.Segment = [copy.Segment];
  }
  return copy;
}

function extractObjectsFromDetail(detailData) {
  if (!detailData) return [];
  if (Array.isArray(detailData.Objects)) return detailData.Objects.map(normalizeObject);
  if (Array.isArray(detailData.objects)) return detailData.objects.map(normalizeObject);

  const collected = [];
  for (const key of OBJECT_COLLECTION_KEYS) {
    const val = detailData[key];
    if (!val) continue;
    const arr = Array.isArray(val) ? val : [val];
    for (const item of arr) {
      if (item && typeof item === 'object') {
        collected.push(normalizeObject(item));
      }
    }
  }
  return collected;
}

function toViewerTrip(rawTrip, detailData = null) {
  if (rawTrip.TripData) {
    const objs = detailData ? extractObjectsFromDetail(detailData) : rawTrip.Objects || [];
    return {
      TripData: rawTrip.TripData,
      Objects: objs.length > 0 ? objs : rawTrip.Objects || [],
    };
  }

  const base = detailData?.Trip || detailData?.trip || rawTrip;
  const {
    id,
    uuid,
    start_date,
    end_date,
    display_name,
    image_url,
    is_private,
    primary_location,
    PrimaryLocationAddress,
    is_trip_owner_inner_circle_sharer,
    description,
  } = base;

  const tripData = {
    ...(id ? { id: String(id) } : {}),
    ...(uuid ? { uuid: String(uuid) } : {}),
    start_date,
    end_date,
    display_name,
    image_url,
    is_private: is_private ?? 'false',
    primary_location,
    ...(PrimaryLocationAddress ? { PrimaryLocationAddress } : {}),
    ...(description ? { description } : {}),
    is_trip_owner_inner_circle_sharer: is_trip_owner_inner_circle_sharer ?? 'false',
  };

  const objects = extractObjectsFromDetail(detailData || rawTrip);
  return { TripData: tripData, Objects: objects };
}

function isEmptyValue(val) {
  if (val === null || val === undefined || val === '') return true;
  if (Array.isArray(val) && val.length === 0) return true;
  if (typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length === 0) return true;
  return false;
}

/**
 * Recursively fills missing/empty properties on `target` from `source`
 * without overwriting existing non-empty values. Returns true if anything changed.
 */
function fillMissingFields(target, source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  let changed = false;

  for (const [key, srcVal] of Object.entries(source)) {
    if (isEmptyValue(srcVal)) continue;

    const tgtVal = target[key];
    if (isEmptyValue(tgtVal)) {
      target[key] = structuredClone(srcVal);
      changed = true;
    } else if (
      typeof tgtVal === 'object' &&
      !Array.isArray(tgtVal) &&
      typeof srcVal === 'object' &&
      !Array.isArray(srcVal)
    ) {
      if (fillMissingFields(tgtVal, srcVal)) changed = true;
    }
  }
  return changed;
}

function objectFallbackKey(obj) {
  const name = (obj.display_name || obj.supplier_name || '').trim().toLowerCase();
  const date = obj.StartDateTime?.date || obj.DateTime?.date || obj.Segment?.[0]?.StartDateTime?.date || '';
  const time = obj.StartDateTime?.time || obj.DateTime?.time || obj.Segment?.[0]?.StartDateTime?.time || '';
  return `${name}|${date}|${time}`;
}

function mergeObjects(existingObjs, scrapedObjs) {
  if (!scrapedObjs || scrapedObjs.length === 0) return false;
  let changed = false;

  const byId = new Map();
  const byFallback = new Map();
  existingObjs.forEach((obj, idx) => {
    if (obj.id) byId.set(String(obj.id), idx);
    byFallback.set(objectFallbackKey(obj), idx);
  });

  for (const srcObj of scrapedObjs) {
    const srcId = srcObj.id ? String(srcObj.id) : null;
    const fbKey = objectFallbackKey(srcObj);
    let matchIdx = srcId && byId.has(srcId) ? byId.get(srcId) : undefined;
    if (matchIdx === undefined && byFallback.has(fbKey)) {
      matchIdx = byFallback.get(fbKey);
    }

    if (matchIdx !== undefined) {
      const existingObj = existingObjs[matchIdx];
      if (fillMissingFields(existingObj, srcObj)) changed = true;
      if (srcId && !byId.has(srcId)) byId.set(srcId, matchIdx);

      // Merge segments if existing has empty/incomplete Segment array
      if (Array.isArray(srcObj.Segment) && srcObj.Segment.length > 0) {
        if (!Array.isArray(existingObj.Segment) || existingObj.Segment.length === 0) {
          existingObj.Segment = structuredClone(srcObj.Segment);
          changed = true;
        } else {
          for (let i = 0; i < srcObj.Segment.length; i++) {
            if (existingObj.Segment[i]) {
              if (fillMissingFields(existingObj.Segment[i], srcObj.Segment[i])) changed = true;
            } else {
              existingObj.Segment.push(structuredClone(srcObj.Segment[i]));
              changed = true;
            }
          }
        }
      }
    } else {
      const newIdx = existingObjs.length;
      existingObjs.push(structuredClone(srcObj));
      if (srcId) byId.set(srcId, newIdx);
      byFallback.set(fbKey, newIdx);
      changed = true;
    }
  }

  return changed;
}

function findMatchingTrip(existingTrips, incomingTrip) {
  const inId = incomingTrip.TripData?.id;
  if (inId) {
    const byId = existingTrips.find((t) => t.TripData?.id && String(t.TripData.id) === String(inId));
    if (byId) return byId;
  }

  const inStart = incomingTrip.TripData?.start_date || '';
  const inEnd = incomingTrip.TripData?.end_date || '';
  const inName = (incomingTrip.TripData?.display_name || '').trim().toLowerCase();

  const exact = existingTrips.find(
    (t) =>
      (t.TripData?.start_date || '') === inStart &&
      (t.TripData?.end_date || '') === inEnd &&
      (t.TripData?.display_name || '').trim().toLowerCase() === inName
  );
  if (exact) return exact;

  // Fallback: unique match on exact start_date + end_date
  const sameDates = existingTrips.filter(
    (t) => (t.TripData?.start_date || '') === inStart && (t.TripData?.end_date || '') === inEnd
  );
  return sameDates.length === 1 ? sameDates[0] : null;
}

async function fetchAllPaginatedTrips(session, { past, newOnly, sinceDate, existingTrips }) {
  const collected = [];
  let pageNum = 1;
  const pageSize = 25;
  const CONCURRENCY = 5;
  const CONSECUTIVE_BOUNDARY_LIMIT = 10;
  let consecutiveBoundaryHits = 0;

  while (true) {
    console.log(`[HTTP] Fetching ${past ? 'past' : 'upcoming'} trips page ${pageNum}...`);
    const data = await fetchTripsList(session, { past, pageNum, pageSize });
    const rawTrips = normalizeTripListResponse(data);
    if (rawTrips.length === 0) break;

    const toFetch = [];
    let hitSyncedBoundary = false;

    for (const rawTrip of rawTrips) {
      const tripUuid = rawTrip.uuid || rawTrip.TripData?.uuid;
      const startDate = rawTrip.start_date || rawTrip.TripData?.start_date || '';
      const displayName = rawTrip.display_name || rawTrip.TripData?.display_name || '';

      const isBeforeSince = Boolean(past && sinceDate && startDate && startDate < sinceDate);
      const prelim = toViewerTrip(rawTrip);
      const existing = findMatchingTrip(existingTrips, prelim);
      const isAlreadySynced = Boolean(newOnly && existing?.TripData?.id);

      if (isBeforeSince || isAlreadySynced) {
        consecutiveBoundaryHits += 1;
        if (consecutiveBoundaryHits >= CONSECUTIVE_BOUNDARY_LIMIT) {
          hitSyncedBoundary = true;
          break;
        }
        continue;
      }

      consecutiveBoundaryHits = 0;
      toFetch.push({ rawTrip, tripUuid, startDate, displayName });
    }

    for (let i = 0; i < toFetch.length; i += CONCURRENCY) {
      const batch = toFetch.slice(i, i + CONCURRENCY);
      const results = await Promise.all(
        batch.map(async ({ rawTrip, tripUuid, startDate, displayName }, idx) => {
          console.log(`[HTTP]   (${i + idx + 1}/${toFetch.length}) ${startDate} ${displayName}`);
          let detailData = null;
          if (tripUuid) {
            detailData = await fetchTripDetails(tripUuid, session);
          }
          return toViewerTrip(rawTrip, detailData);
        })
      );
      collected.push(...results);
      if (i + CONCURRENCY < toFetch.length) await sleep(150);
    }

    if (hitSyncedBoundary || rawTrips.length < pageSize) break;
    pageNum += 1;
    await sleep(200);
  }

  return collected;
}

async function main() {
  const args = parseCliArgs();
  if (args.help) {
    printHelp();
    return;
  }

  const dataFile = path.resolve(args.file);
  const rawContent = await fs.readFile(dataFile, 'utf8');
  const jsonDoc = JSON.parse(rawContent);

  if (!jsonDoc.rawData || !Array.isArray(jsonDoc.rawData.Trips)) {
    throw new Error(`Unexpected format in ${dataFile}: missing rawData.Trips array.`);
  }

  const existingTrips = jsonDoc.rawData.Trips;
  const hasSyncedBefore = Boolean(jsonDoc._syncMeta?.lastFullSyncAt) || existingTrips.some((t) => Boolean(t.TripData?.id));

  // Determine mode: --new-only, --full, or auto-detect based on whether a sync has run before
  const newOnly = args['new-only'] ? true : args.full ? false : hasSyncedBefore;
  console.log(
    `Mode: ${newOnly ? 'incremental (new trips only)' : 'full backfill (all trips + missing details)'}`
  );
  if (args.since) console.log(`Filtering trips with start_date >= ${args.since}`);

  let session = args.discover ? null : await loadSession();
  if (!session || !session.cookieHeader) {
    session = await refreshSessionViaPlaywright({
      forceDiscover: args.discover,
      autoLogin: args['auto-login'],
    });
  }

  // Fetch upcoming trips first, then past trips
  const upcoming = await fetchAllPaginatedTrips(session, {
    past: false,
    newOnly,
    sinceDate: args.since,
    existingTrips,
  });

  const past = await fetchAllPaginatedTrips(session, {
    past: true,
    newOnly,
    sinceDate: args.since,
    existingTrips,
  });

  const scrapedTrips = [...upcoming, ...past];
  console.log(`Fetched ${scrapedTrips.length} trip(s) from TripIt.`);

  let addedCount = 0;
  let updatedCount = 0;

  for (const scraped of scrapedTrips) {
    const match = findMatchingTrip(existingTrips, scraped);
    if (match) {
      const tripChanged = fillMissingFields(match.TripData, scraped.TripData);
      if (!Array.isArray(match.Objects)) match.Objects = [];
      const objsChanged = mergeObjects(match.Objects, scraped.Objects);
      if (tripChanged || objsChanged) {
        updatedCount += 1;
      }
    } else {
      existingTrips.push(scraped);
      addedCount += 1;
    }
  }

  // Keep trips sorted newest-first by start_date
  existingTrips.sort((a, b) => {
    const da = a.TripData?.start_date || '';
    const db = b.TripData?.start_date || '';
    return db.localeCompare(da);
  });

  console.log(`Summary: ${addedCount} new trip(s) added, ${updatedCount} existing trip(s) updated.`);

  if (args['dry-run']) {
    console.log('[Dry Run] No changes written to disk.');
    return;
  }

  if (addedCount === 0 && updatedCount === 0) {
    console.log('Everything is already up to date.');
    return;
  }

  // Create backup before overwriting
  const backupFile = `${dataFile}.bak`;
  await fs.writeFile(backupFile, rawContent, 'utf8');
  console.log(`Backup saved to ${backupFile}`);

  jsonDoc.exportDate = new Date().toISOString();
  if (!newOnly) {
    jsonDoc._syncMeta = { ...(jsonDoc._syncMeta || {}), lastFullSyncAt: jsonDoc.exportDate };
  }
  await fs.writeFile(dataFile, JSON.stringify(jsonDoc, null, 2), 'utf8');
  console.log(`Updated ${dataFile} (${existingTrips.length} total trips).`);
}

main().catch((err) => {
  console.error('Sync failed:', err);
  process.exit(1);
});
