/**
 * Smart route analysis, deduplication, geocode sanity checking,
 * airspace-aware corridor presets, and smooth 3D spherical curve engine.
 *
 * 100% client-side — no data leaves the browser.
 */

export const DEG = Math.PI / 180;

export const DEFAULT_TRAVEL_OVERRIDES = {
  ignoredLegIds: [],
  modeOverrides: {},
  corridorOverrides: {},
  geocodeOverrides: {},
  includeModes: {
    plane: true,
    train: true,
    ferry: true,
    car: false,
    bus: false,
  },
};

export function normalizeOverrides(input) {
  if (!input || typeof input !== 'object') {
    return {
      ...DEFAULT_TRAVEL_OVERRIDES,
      includeModes: { ...DEFAULT_TRAVEL_OVERRIDES.includeModes },
    };
  }
  return {
    ignoredLegIds: Array.isArray(input.ignoredLegIds) ? [...new Set(input.ignoredLegIds.filter(Boolean))] : [],
    modeOverrides: input.modeOverrides && typeof input.modeOverrides === 'object' ? { ...input.modeOverrides } : {},
    corridorOverrides: input.corridorOverrides && typeof input.corridorOverrides === 'object' ? { ...input.corridorOverrides } : {},
    geocodeOverrides: input.geocodeOverrides && typeof input.geocodeOverrides === 'object' ? { ...input.geocodeOverrides } : {},
    includeModes: {
      ...DEFAULT_TRAVEL_OVERRIDES.includeModes,
      ...(input.includeModes && typeof input.includeModes === 'object' ? input.includeModes : {}),
    },
  };
}

// Reusable airspace-aware corridor presets [lat, lon]
export const CORRIDOR_PRESETS = {
  great_circle: {
    id: 'great_circle',
    label: 'Direct Great Circle',
    shortLabel: 'Direct',
    waypoints: null,
  },
  south_russia_mad_nrt: {
    id: 'south_russia_mad_nrt',
    label: 'South of Russia (MAD → NRT)',
    shortLabel: 'South of Russia',
    waypoints: [
      [42.0, 14.0],
      [40.8, 34.0],
      [40.5, 49.0],
      [41.5, 68.0],
      [40.5, 90.0],
      [38.5, 114.0],
      [36.8, 127.5],
    ],
  },
  south_russia_hel_icn: {
    id: 'south_russia_hel_icn',
    label: 'South of Russia (HEL → ICN)',
    shortLabel: 'South of Russia',
    waypoints: [
      [52.0, 22.0],
      [43.5, 31.0],
      [40.5, 47.5],
      [40.5, 62.5],
      [41.0, 77.0],
      [39.5, 98.0],
      [37.5, 118.0],
    ],
  },
  north_pole_icn_hel: {
    id: 'north_pole_icn_hel',
    label: 'North Pole (ICN → HEL)',
    shortLabel: 'North Pole',
    waypoints: [
      [43.5, 144.0],
      [56.0, 174.0],
      [70.5, -155.0],
      [87.5, -120.0],
      [78.0, 15.0],
      [69.0, 22.0],
    ],
  },
  east_canada_nrt_mad: {
    id: 'east_canada_nrt_mad',
    label: 'Eastbound Pacific / Canada (NRT → MAD)',
    shortLabel: 'East / Canada',
    waypoints: [
      [47.5, 175.0],
      [57.5, -160.0],
      [64.5, -135.0],
      [66.5, -95.0],
      [60.5, -45.0],
    ],
  },
};

export function getSuggestedCorridorId(fromCode, toCode) {
  const key = `${fromCode || ''}->${toCode || ''}`.toUpperCase();
  if (key === 'MAD->NRT' || key === 'MAD->HND') return 'south_russia_mad_nrt';
  if (key === 'NRT->MAD' || key === 'HND->MAD') return 'east_canada_nrt_mad';
  if (key === 'HEL->ICN' || key === 'HEL->GMP') return 'south_russia_hel_icn';
  if (key === 'ICN->HEL' || key === 'GMP->HEL') return 'north_pole_icn_hel';
  return 'great_circle';
}

export function getCorridorWaypoints(leg, corridorOverrides = {}) {
  const routeKey = `${leg.fromCode || leg.from.name}->${leg.toCode || leg.to.name}`;
  const override = corridorOverrides[leg.id] || corridorOverrides[routeKey];
  if (Array.isArray(override)) return override;
  const presetId = override || getSuggestedCorridorId(leg.fromCode, leg.toCode);
  return CORRIDOR_PRESETS[presetId]?.waypoints || null;
}

export function getActiveCorridorId(leg, corridorOverrides = {}) {
  const routeKey = `${leg.fromCode || leg.from.name}->${leg.toCode || leg.to.name}`;
  const override = corridorOverrides[leg.id] || corridorOverrides[routeKey];
  if (typeof override === 'string' && CORRIDOR_PRESETS[override]) return override;
  return getSuggestedCorridorId(leg.fromCode, leg.toCode);
}

export function haversineKm(a, b) {
  const R = 6371;
  const dLat = (b.lat - a.lat) * DEG;
  const dLon = (b.lon - a.lon) * DEG;
  const lat1 = a.lat * DEG;
  const lat2 = b.lat * DEG;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function computeLegDistanceKm(from, to, waypoints) {
  if (Array.isArray(waypoints) && waypoints.length > 0) {
    const pts = [from, ...waypoints.map(([lat, lon]) => ({ lat, lon })), to];
    let sum = 0;
    for (let i = 0; i < pts.length - 1; i++) sum += haversineKm(pts[i], pts[i + 1]);
    return Math.round(sum);
  }
  return Math.round(haversineKm(from, to));
}

// Lightweight country name -> ISO2 map for geocode sanity checks
const ADDRESS_COUNTRY_HINTS = [
  ['botswana', 'BW'],
  ['namibia', 'NA'],
  ['south africa', 'ZA'],
  ['ethiopia', 'ET'],
  ['senegal', 'SN'],
  ['morocco', 'MA'],
  ['nigeria', 'NG'],
  ['japan', 'JP'],
  ['south korea', 'KR'],
  ['korea', 'KR'],
  ['switzerland', 'CH'],
  ['italy', 'IT'],
  ['france', 'FR'],
  ['spain', 'ES'],
  ['romania', 'RO'],
  ['germany', 'DE'],
  ['netherlands', 'NL'],
  ['belgium', 'BE'],
  ['finland', 'FI'],
  ['united kingdom', 'GB'],
  ['united states', 'US'],
  ['canada', 'CA'],
  ['australia', 'AU'],
  ['thailand', 'TH'],
  ['portugal', 'PT'],
];

/**
 * Extract structured legs directly from raw TripIt JSON for a given year (or 'all').
 * Properly separates Flight, Rail, Car, and Ferry objects.
 */
export function extractLegsFromRawData(rawData, airportCoords = {}, iataToCountry = {}, year = '2026', overrides = DEFAULT_TRAVEL_OVERRIDES) {
  if (!rawData || !Array.isArray(rawData.Trips)) {
    return { legs: [], issues: { duplicates: [], conflicts: [], geocodeWarnings: [] } };
  }

  const normOverrides = normalizeOverrides(overrides);
  const yearStr = String(year);
  const allLegs = [];
  const geocodeWarnings = [];

  const trips = rawData.Trips.filter((t) => {
    if (yearStr === 'all') return true;
    const td = t.TripData || {};
    const s = td.start_date || '';
    const e = td.end_date || '';
    return s.startsWith(yearStr) || e.startsWith(yearStr) || (s < `${yearStr}-01-01` && e >= `${yearStr}-01-01`);
  }).sort((a, b) => (a.TripData?.start_date || '').localeCompare(b.TripData?.start_date || ''));

  for (const t of trips) {
    const td = t.TripData || {};
    const tripId = td.id || td.display_name || '';
    const tripLabel = td.display_name || 'Trip';
    const dateLabel = td.start_date ? td.start_date.slice(0, 7) : '';

    for (const obj of (t.Objects || [])) {
      const dn = obj.display_name || '';

      // Geocode sanity check for stays/lodging
      const addr = obj.Address;
      if (addr?.address && addr?.country) {
        const lower = addr.address.toLowerCase();
        for (const [hintName, hintIso] of ADDRESS_COUNTRY_HINTS) {
          if (lower.includes(hintName) && addr.country.toUpperCase() !== hintIso) {
            const stayKey = `${tripId}|${dn}|${obj.StartDateTime?.date || ''}`;
            const fixed = normOverrides.geocodeOverrides[stayKey];
            geocodeWarnings.push({
              id: stayKey,
              tripLabel,
              name: dn,
              address: addr.address,
              reportedCountry: addr.country.toUpperCase(),
              expectedCountry: hintIso,
              resolved: Boolean(fixed),
            });
            break;
          }
        }
      }

      if (dn === 'Flight' && Array.isArray(obj.Segment)) {
        for (const seg of obj.Segment) {
          const fromCode = seg.start_airport_code || '';
          const toCode = seg.end_airport_code || '';
          if (!fromCode || !toCode) continue;
          const fc = airportCoords[fromCode];
          const tc = airportCoords[toCode];
          if (!fc || !tc) continue;
          const d = seg.StartDateTime?.date || '';
          if (yearStr !== 'all' && !d.startsWith(yearStr)) continue;
          const flightNo = `${seg.marketing_airline_code || ''}${seg.marketing_flight_number || ''}`;
          const id = `${d}|${fromCode}|${toCode}|plane|${flightNo}`;
          const mode = normOverrides.modeOverrides[id] || 'plane';
          const leg = {
            id,
            tripId,
            tripLabel,
            dateLabel,
            date: d,
            time: seg.StartDateTime?.time || '00:00:00',
            fromCode,
            toCode,
            flightNo,
            rawMode: 'plane',
            mode,
            from: {
              name: seg.start_city_name || fromCode,
              lat: fc[0],
              lon: fc[1],
              country: iataToCountry[fromCode] || '',
            },
            to: {
              name: seg.end_city_name || toCode,
              lat: tc[0],
              lon: tc[1],
              country: iataToCountry[toCode] || '',
            },
          };
          leg.corridorId = getActiveCorridorId(leg, normOverrides.corridorOverrides);
          leg.waypoints = getCorridorWaypoints(leg, normOverrides.corridorOverrides);
          leg.distanceKm = computeLegDistanceKm(leg.from, leg.to, leg.waypoints);
          leg.ignored = normOverrides.ignoredLegIds.includes(id);
          allLegs.push(leg);
        }
      } else if (dn === 'Rail' && Array.isArray(obj.Segment)) {
        for (const seg of obj.Segment) {
          const sa = seg.StartStationAddress;
          const ea = seg.EndStationAddress;
          const d = seg.StartDateTime?.date || '';
          if (yearStr !== 'all' && !d.startsWith(yearStr)) continue;
          const sLat = parseFloat(sa?.latitude);
          const sLon = parseFloat(sa?.longitude);
          const eLat = parseFloat(ea?.latitude);
          const eLon = parseFloat(ea?.longitude);
          if (!Number.isFinite(sLat) || !Number.isFinite(eLat)) continue;
          const fromName = sa?.city || seg.start_station_name || 'Origin';
          const toName = ea?.city || seg.end_station_name || 'Destination';
          const isBus = /express bus|bus terminal/i.test(`${seg.start_station_name || ''} ${seg.end_station_name || ''}`);
          const rawMode = isBus ? 'bus' : 'train';
          const id = `${d}|${fromName}|${toName}|${rawMode}|${seg.carrier_name || ''}`;
          const mode = normOverrides.modeOverrides[id] || rawMode;
          const leg = {
            id,
            tripId,
            tripLabel,
            dateLabel,
            date: d,
            time: seg.StartDateTime?.time || '00:00:00',
            fromCode: '',
            toCode: '',
            flightNo: seg.carrier_name || (isBus ? 'BUS' : 'RAIL'),
            rawMode,
            mode,
            from: { name: fromName, lat: sLat, lon: sLon, country: (sa?.country || '').toUpperCase() },
            to: { name: toName, lat: eLat, lon: eLon, country: (ea?.country || '').toUpperCase() },
            corridorId: 'great_circle',
            waypoints: null,
          };
          leg.distanceKm = computeLegDistanceKm(leg.from, leg.to, null);
          leg.ignored = normOverrides.ignoredLegIds.includes(id);
          allLegs.push(leg);
        }
      }
    }
  }

  allLegs.sort((a, b) => `${a.date}T${a.time}`.localeCompare(`${b.date}T${b.time}`));

  // Detect duplicates (same date + origin + dest + rawMode)
  const dupGroups = new Map();
  for (const l of allLegs) {
    const key = `${l.date}|${l.fromCode || l.from.name}|${l.toCode || l.to.name}|${l.rawMode}`;
    if (!dupGroups.has(key)) dupGroups.set(key, []);
    dupGroups.get(key).push(l);
  }
  const duplicates = [];
  for (const [key, group] of dupGroups) {
    if (group.length > 1) {
      duplicates.push({ key, legs: group });
    }
  }

  // Detect conflicting departures (same date + origin + flight mode, different destinations)
  const depGroups = new Map();
  for (const l of allLegs) {
    if (l.rawMode !== 'plane') continue;
    const key = `${l.date}|${l.fromCode || l.from.name}`;
    if (!depGroups.has(key)) depGroups.set(key, []);
    depGroups.get(key).push(l);
  }
  const conflicts = [];
  for (const [key, group] of depGroups) {
    const dests = new Set(group.map((g) => g.toCode || g.to.name));
    if (dests.size > 1) {
      conflicts.push({ key, date: group[0].date, origin: group[0].from.name, legs: group });
    }
  }

  return {
    legs: allLegs,
    issues: { duplicates, conflicts, geocodeWarnings },
  };
}

// --- 3D Spherical Geometry Helpers ---

export function toVec3(latDeg, lonDeg) {
  const lat = latDeg * DEG;
  const lon = lonDeg * DEG;
  const cl = Math.cos(lat);
  return [cl * Math.cos(lon), Math.sin(lat), cl * Math.sin(lon)];
}

export function normalizeVec3(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

export function slerpVec3(a, b, t) {
  const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  const theta = Math.acos(dot);
  if (theta < 1e-5) return [a[0], a[1], a[2]];
  const sinT = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sinT;
  const wb = Math.sin(t * theta) / sinT;
  return [wa * a[0] + wb * b[0], wa * a[1] + wb * b[1], wa * a[2] + wb * b[2]];
}

export function vecToLatLon(v) {
  const lat = Math.asin(Math.max(-1, Math.min(1, v[1]))) / DEG;
  const lon = Math.atan2(v[2], v[0]) / DEG;
  return [lat, lon];
}

/**
 * Smooth Catmull-Rom spline on the unit sphere so multi-waypoint airspace
 * corridors (South of Russia, North Pole, Eastbound Canada) render as silky curves.
 */
function catmullRomVec3(p0, p1, p2, p3, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  const out = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    out[i] = 0.5 * (
      (2 * p1[i]) +
      (-p0[i] + p2[i]) * t +
      (2 * p0[i] - 5 * p1[i] + 4 * p2[i] - p3[i]) * t2 +
      (-p0[i] + 3 * p1[i] - 3 * p2[i] + p3[i]) * t3
    );
  }
  return normalizeVec3(out);
}

/**
 * Build precomputed 3D curve samples for every leg, with:
 * - Smooth spherical Catmull-Rom curves through airspace waypoints
 * - Automatic lateral bow separation for return legs between the same airports
 */
export function buildSmoothCurves(legs) {
  const pairTotals = new Map();
  const pairDirSeen = new Map();

  for (const leg of legs) {
    if (Array.isArray(leg.waypoints) && leg.waypoints.length > 0) continue;
    const key = [leg.from.name, leg.to.name].sort().join('||') + '||' + leg.mode;
    pairTotals.set(key, (pairTotals.get(key) || 0) + 1);
  }

  return legs.map((leg) => {
    const vFrom = toVec3(leg.from.lat, leg.from.lon);
    const vTo = toVec3(leg.to.lat, leg.to.lon);
    const curve = [];

    if (Array.isArray(leg.waypoints) && leg.waypoints.length > 0) {
      const pts = [vFrom, ...leg.waypoints.map(([la, lo]) => toVec3(la, lo)), vTo];
      const segSub = 10;
      const raw = [];
      for (let s = 0; s < pts.length - 1; s++) {
        const p0 = pts[Math.max(0, s - 1)];
        const p1 = pts[s];
        const p2 = pts[s + 1];
        const p3 = pts[Math.min(pts.length - 1, s + 2)];
        for (let k = (s === 0 ? 0 : 1); k <= segSub; k++) {
          raw.push(catmullRomVec3(p0, p1, p2, p3, k / segSub));
        }
      }
      // Compute cumulative arc length for uniform velocity
      const cum = [0];
      let total = 0;
      for (let i = 1; i < raw.length; i++) {
        const d = Math.acos(Math.max(-1, Math.min(1, raw[i - 1][0] * raw[i][0] + raw[i - 1][1] * raw[i][1] + raw[i - 1][2] * raw[i][2])));
        total += d;
        cum.push(total);
      }
      for (let i = 0; i < raw.length; i++) {
        curve.push({ v: raw[i], f: total > 0 ? cum[i] / total : 0 });
      }
    } else {
      const samples = leg.distanceKm > 2500 ? 28 : leg.distanceKm > 400 ? 16 : 10;
      const isForward = leg.from.name <= leg.to.name;
      const pairKey = [leg.from.name, leg.to.name].sort().join('||') + '||' + leg.mode;
      const totalForPair = pairTotals.get(pairKey) || 1;
      let lateralOffset = 0;
      let normal = [0, 0, 0];

      if (totalForPair > 1) {
        const dirKey = `${pairKey}||${isForward ? 'F' : 'R'}`;
        const seenIdx = pairDirSeen.get(dirKey) || 0;
        pairDirSeen.set(dirKey, seenIdx + 1);
        const vA = isForward ? vFrom : vTo;
        const vB = isForward ? vTo : vFrom;
        const nx = vA[1] * vB[2] - vA[2] * vB[1];
        const ny = vA[2] * vB[0] - vA[0] * vB[2];
        const nz = vA[0] * vB[1] - vA[1] * vB[0];
        const nLen = Math.hypot(nx, ny, nz);
        if (nLen > 1e-6) {
          normal = [nx / nLen, ny / nLen, nz / nLen];
          const dot = Math.max(-1, Math.min(1, vFrom[0] * vTo[0] + vFrom[1] * vTo[1] + vFrom[2] * vTo[2]));
          const ang = Math.acos(dot);
          const baseAmp = Math.min(0.052, Math.max(0.011, ang * 0.14));
          lateralOffset = (isForward ? 1 : -1) * baseAmp * (1 + Math.min(seenIdx, 4) * 0.18);
        }
      }

      for (let k = 0; k <= samples; k++) {
        const f = k / samples;
        let v = slerpVec3(vFrom, vTo, f);
        if (lateralOffset !== 0) {
          const bow = Math.sin(Math.PI * f) * lateralOffset;
          v = normalizeVec3([v[0] + normal[0] * bow, v[1] + normal[1] * bow, v[2] + normal[2] * bow]);
        }
        curve.push({ v, f });
      }
    }

    return { leg, vFrom, vTo, curve };
  });
}

export function sampleCurveVec(curve, t) {
  const p = Math.max(0, Math.min(1, t));
  if (p <= 0) return curve[0].v;
  if (p >= 1) return curve[curve.length - 1].v;
  for (let i = 0; i < curve.length - 1; i++) {
    if (p <= curve[i + 1].f) {
      const span = curve[i + 1].f - curve[i].f || 1;
      return slerpVec3(curve[i].v, curve[i + 1].v, (p - curve[i].f) / span);
    }
  }
  return curve[curve.length - 1].v;
}
