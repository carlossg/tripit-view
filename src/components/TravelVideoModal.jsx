import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { X, Play, Pause, Download, AlertTriangle, Route, Sliders, CheckCircle2, Eye, EyeOff } from 'lucide-react';
import {
  CORRIDOR_PRESETS,
  DEG,
  buildSmoothCurves,
  extractLegsFromRawData,
  normalizeOverrides,
  sampleCurveVec,
  toVec3,
  vecToLatLon,
} from '../utils/routeEngine';

const MODE_STYLE = {
  plane: { color: '#3b82f6', casing: '#163366', glow: 'rgba(59,130,246,0.45)', label: 'PLANE', width: 3.2 },
  train: { color: '#a855f7', casing: '#3b0764', glow: 'rgba(168,85,247,0.45)', label: 'TRAIN', width: 2.6 },
  ferry: { color: '#14b8a6', casing: '#134e4a', glow: 'rgba(20,184,166,0.45)', label: 'FERRY', width: 2.6 },
  car:   { color: '#34d399', casing: '#064e3b', glow: 'rgba(52,211,153,0.45)', label: 'CAR',   width: 2.5 },
  bus:   { color: '#fb923c', casing: '#7c2d12', glow: 'rgba(251,146,60,0.45)', label: 'BUS',   width: 2.5 },
};

function isoToFlag(iso) {
  if (!iso || iso.length !== 2) return '';
  const code = iso.toUpperCase();
  return String.fromCodePoint(0x1f1e6 + code.charCodeAt(0) - 65, 0x1f1e6 + code.charCodeAt(1) - 65);
}

const ASPECT_PRESETS = {
  '9:16': { w: 720, h: 1280, label: '9:16' },
  '1:1':  { w: 900, h: 900,  label: '1:1' },
  '16:9': { w: 1280, h: 720, label: '16:9' },
};

function clamp(v, lo = 0, hi = 1) { return v < lo ? lo : v > hi ? hi : v; }
function lerp(a, b, t) { return a + (b - a) * t; }
function easeInOutCubic(t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; }
function easeOutCubic(t) { return 1 - Math.pow(1 - t, 3); }

function makeVecProjector(camLatDeg, camLonDeg, radius, cx, cy) {
  const phi0 = camLatDeg * DEG;
  const lam0 = camLonDeg * DEG;
  const sinP0 = Math.sin(phi0), cosP0 = Math.cos(phi0);
  const sinL0 = Math.sin(lam0), cosL0 = Math.cos(lam0);
  const fx = cosP0 * cosL0, fy = sinP0, fz = cosP0 * sinL0;
  const rx = -sinL0, ry = 0, rz = cosL0;
  const ux = -sinP0 * cosL0, uy = cosP0, uz = -sinP0 * sinL0;
  return (v, alt = 0) => {
    const r = radius * (1 + alt);
    return {
      x: cx + r * (v[0] * rx + v[1] * ry + v[2] * rz),
      y: cy - r * (v[0] * ux + v[1] * uy + v[2] * uz),
      z: v[0] * fx + v[1] * fy + v[2] * fz,
    };
  };
}

function arcAltitude(leg, t) {
  if (leg.mode !== 'plane') return 0.004;
  const h = Math.min(0.22, Math.max(0.03, (leg.distanceKm / 11000) * 0.2));
  return Math.sin(Math.PI * t) * h;
}

const STARS = (() => {
  const out = [];
  let s = 20261223;
  const rand = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  for (let i = 0; i < 160; i++) {
    out.push({ x: rand(), y: rand(), r: 0.6 + rand() * 1.4, a: 0.2 + rand() * 0.6 });
  }
  return out;
})();

const TravelVideoModal = ({ rawData, airportCoords, iataToCountry, overrides, onUpdateOverrides, onClose }) => {
  const normOverrides = useMemo(() => normalizeOverrides(overrides), [overrides]);
  const [worldData, setWorldData] = useState(null);
  const [aspect, setAspect] = useState('9:16');
  const [durationSec, setDurationSec] = useState(25);
  const [playing, setPlaying] = useState(true);
  const [progress, setProgress] = useState(0); // 0..1
  const [activeTab, setActiveTab] = useState('issues');
  const [recording, setRecording] = useState(false);
  const [recordStatus, setRecordStatus] = useState('');
  const [legFilter, setLegFilter] = useState('');

  const availableYears = useMemo(() => {
    const years = new Set();
    for (const t of (rawData?.Trips || [])) {
      const y = (t.TripData?.start_date || '').slice(0, 4);
      if (/^\d{4}$/.test(y)) years.add(y);
    }
    const sorted = [...years].sort().reverse();
    return sorted.length ? sorted : ['2026'];
  }, [rawData]);

  const [selectedYear, setSelectedYear] = useState(() => (availableYears.includes('2026') ? '2026' : availableYears[0]));

  const canvasRef = useRef(null);
  const rafRef = useRef(null);
  const lastTsRef = useRef(null);
  const progressRef = useRef(0);
  const earthTexRef = useRef(null);
  const globeBufRef = useRef(null);
  const globeImgRef = useRef(null);

  // Load lightweight world map + satellite Earth texture once
  useEffect(() => {
    const baseUrl = import.meta.env.BASE_URL || '/';
    fetch(`${baseUrl}world_lite.json`)
      .then((r) => r.json())
      .then((data) => {
        const prepped = data.map((c) => ({
          ...c,
          vecPolys: c.polys.map((ring) => ring.map(([lon, lat]) => toVec3(lat, lon))),
        }));
        setWorldData(prepped);
      })
      .catch((err) => console.error('Failed to load world_lite.json:', err));

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const tw = Math.min(img.width, 1024);
      const th = Math.min(img.height, 512);
      const tc = document.createElement('canvas');
      tc.width = tw;
      tc.height = th;
      const tctx = tc.getContext('2d');
      tctx.drawImage(img, 0, 0, tw, th);
      earthTexRef.current = { w: tw, h: th, data: tctx.getImageData(0, 0, tw, th).data };
    };
    img.src = `${baseUrl}earth-blue-marble.jpg`;
  }, []);

  const { legs: allLegs, issues } = useMemo(
    () => extractLegsFromRawData(rawData, airportCoords, iataToCountry, selectedYear, normOverrides),
    [rawData, airportCoords, iataToCountry, selectedYear, normOverrides]
  );

  const activeLegs = useMemo(
    () => allLegs.filter((l) => !l.ignored && normOverrides.includeModes[l.mode]),
    [allLegs, normOverrides.includeModes]
  );

  const schedule = useMemo(() => {
    const curved = buildSmoothCurves(activeLegs);
    const introEnd = 0.08;
    const routeEnd = 0.84;
    const span = routeEnd - introEnd;
    const weights = curved.map(({ leg }) => {
      const base = leg.mode === 'plane' ? 0.16 : 0.10;
      return base + Math.pow(Math.max(leg.distanceKm, 25), 0.34) * 0.045;
    });
    const sumW = weights.reduce((a, b) => a + b, 0) || 1;
    let cursor = introEnd;
    let prevLat = 36, prevLon = -12;
    return curved.map((item, idx) => {
      const dur = (weights[idx] / sumW) * span;
      const midLat = (item.leg.from.lat + item.leg.to.lat) / 2;
      let dLon = item.leg.to.lon - item.leg.from.lon;
      if (dLon > 180) dLon -= 360;
      if (dLon < -180) dLon += 360;
      const midLon = item.leg.from.lon + dLon / 2;
      let stepLon = midLon - prevLon;
      if (stepLon > 180) stepLon -= 360;
      if (stepLon < -180) stepLon += 360;
      const camFromLat = prevLat;
      const camFromLon = prevLon;
      const camToLat = lerp(prevLat, clamp(midLat, -55, 62), 0.78);
      const camToLon = prevLon + stepLon * 0.85;
      if (Array.isArray(item.leg.waypoints) && item.leg.waypoints.length > 0) {
        prevLat = item.leg.to.lat;
        prevLon = item.leg.to.lon;
      } else {
        prevLat = camToLat;
        prevLon = camToLon;
      }
      const entry = {
        ...item,
        start: cursor,
        end: cursor + dur,
        dur,
        camFromLat,
        camFromLon,
        camToLat,
        camToLon,
      };
      cursor += dur;
      return entry;
    });
  }, [activeLegs]);

  const summary = useMemo(() => {
    const cities = new Set();
    const countries = new Set();
    let totalKm = 0;
    const trips = new Set();
    const modeCounts = { plane: 0, train: 0, ferry: 0, car: 0, bus: 0 };
    for (const l of activeLegs) {
      totalKm += l.distanceKm;
      cities.add(l.from.name);
      cities.add(l.to.name);
      if (l.from.country) countries.add(l.from.country);
      if (l.to.country) countries.add(l.to.country);
      trips.add(l.tripId);
      modeCounts[l.mode] = (modeCounts[l.mode] || 0) + 1;
    }
    return {
      totalKm,
      earth: (totalKm / 40075).toFixed(1),
      cities: cities.size,
      countries: countries.size,
      trips: trips.size,
      legs: activeLegs.length,
      countriesList: [...countries],
      modeCounts,
    };
  }, [activeLegs]);

  const drawFrame = useCallback((p) => {
    const canvas = canvasRef.current;
    if (!canvas || !worldData) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.width;
    const H = canvas.height;
    const isTall = H > W;
    const cx = W / 2;
    const cy = isTall ? H * 0.45 : H * 0.48;
    const baseRad = Math.min(W, H) * (isTall ? 0.39 : 0.34);

    // Matte dark charcoal background matching Instagram reference (no starfield)
    ctx.fillStyle = '#1f1f1f';
    ctx.fillRect(0, 0, W, H);

    const introEnd = 0.08;
    const routeEnd = 0.84;

    let camLat = 28, camLon = 0, radius = baseRad;
    let activeIdx = -1, legProg = 0, showAll = false;
    const visitedCountries = new Set();
    const visitedCities = new Set();
    let km = 0;

    if (p < introEnd || schedule.length === 0) {
      const ip = p / introEnd;
      camLon = -25 + ip * 30;
      camLat = 26 + ip * 8;
      visitedCountries.add('ES');
    } else if (p < routeEnd) {
      activeIdx = schedule.length - 1;
      for (let i = 0; i < schedule.length; i++) {
        if (p <= schedule[i].end) { activeIdx = i; break; }
      }
      const item = schedule[activeIdx];
      legProg = clamp((p - item.start) / (item.dur || 1e-4));
      const ce = easeInOutCubic(legProg);
      if (Array.isArray(item.leg.waypoints) && item.leg.waypoints.length > 0) {
        const [pLat, pLon] = vecToLatLon(sampleCurveVec(item.curve, legProg));
        camLat = clamp(pLat * 0.85, -55, 62);
        camLon = pLon;
      } else {
        camLat = lerp(item.camFromLat, item.camToLat, ce);
        camLon = lerp(item.camFromLon, item.camToLon, ce);
      }
      for (let i = 0; i < activeIdx; i++) {
        const l = schedule[i].leg;
        km += l.distanceKm;
        visitedCities.add(l.from.name);
        visitedCities.add(l.to.name);
        if (l.from.country) visitedCountries.add(l.from.country);
        if (l.to.country) visitedCountries.add(l.to.country);
      }
      km += item.leg.distanceKm * legProg;
      visitedCities.add(item.leg.from.name);
      if (item.leg.from.country) visitedCountries.add(item.leg.from.country);
      if (legProg > 0.7) {
        visitedCities.add(item.leg.to.name);
        if (item.leg.to.country) visitedCountries.add(item.leg.to.country);
      }
    } else {
      showAll = true;
      const op = clamp((p - routeEnd) / (1 - routeEnd));
      camLat = 24;
      camLon = 16 + op * 36;
      summary.countriesList.forEach((c) => visitedCountries.add(c));
      km = summary.totalKm;
    }

    // Thin crisp pale-blue atmospheric horizon glow
    const halo = ctx.createRadialGradient(cx, cy, radius * 0.96, cx, cy, radius * 1.07);
    halo.addColorStop(0, 'rgba(147,210,255,0.42)');
    halo.addColorStop(0.45, 'rgba(96,165,250,0.16)');
    halo.addColorStop(1, 'rgba(31,31,31,0)');
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(cx, cy, radius * 1.07, 0, Math.PI * 2);
    ctx.fill();

    // Globe clip
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.clip();

    const earthTex = earthTexRef.current;
    if (earthTex) {
      const s = 0.5;
      const size = Math.max(64, Math.round(radius * 2 * s));
      if (!globeBufRef.current) globeBufRef.current = document.createElement('canvas');
      const gbuf = globeBufRef.current;
      if (gbuf.width !== size || gbuf.height !== size) {
        gbuf.width = size;
        gbuf.height = size;
        globeImgRef.current = gbuf.getContext('2d').createImageData(size, size);
      }
      const out = globeImgRef.current.data;
      const tw = earthTex.w, th = earthTex.h, tex = earthTex.data;
      const phi0 = camLat * DEG, lam0 = camLon * DEG;
      const sinP0 = Math.sin(phi0), cosP0 = Math.cos(phi0);
      const sinL0 = Math.sin(lam0), cosL0 = Math.cos(lam0);
      const fx = cosP0 * cosL0, fy = sinP0, fz = cosP0 * sinL0;
      const rx = -sinL0, ry = 0, rz = cosL0;
      const ux = -sinP0 * cosL0, uy = cosP0, uz = -sinP0 * sinL0;
      const half = size * 0.5, invHalf = 1 / half;
      const invTwoPi = 1 / (Math.PI * 2), invPi = 1 / Math.PI;
      for (let py = 0; py < size; py++) {
        const ny = (half - (py + 0.5)) * invHalf, ny2 = ny * ny, rowOff = py * size * 4;
        for (let px = 0; px < size; px++) {
          const nx = ((px + 0.5) - half) * invHalf, r2 = nx * nx + ny2, oIdx = rowOff + px * 4;
          if (r2 > 1) { out[oIdx + 3] = 0; continue; }
          const nz = Math.sqrt(1 - r2);
          const vx = nx * rx + ny * ux + nz * fx;
          const vy = nx * ry + ny * uy + nz * fy;
          const vz = nx * rz + ny * uz + nz * fz;
          const lat = Math.asin(vy < -1 ? -1 : vy > 1 ? 1 : vy);
          const lon = Math.atan2(vz, vx);
          let tx = ((lon * invTwoPi + 0.5) * tw) | 0;
          let ty = ((0.5 - lat * invPi) * th) | 0;
          if (tx >= tw) tx -= tw; else if (tx < 0) tx += tw;
          if (ty >= th) ty = th - 1; else if (ty < 0) ty = 0;
          const tIdx = (ty * tw + tx) * 4;
          const rim = Math.pow(1 - nz, 3.2);
          out[oIdx] = Math.min(255, tex[tIdx] * (1 - rim * 0.35) + 125 * rim * 0.55);
          out[oIdx + 1] = Math.min(255, tex[tIdx + 1] * (1 - rim * 0.25) + 185 * rim * 0.6);
          out[oIdx + 2] = Math.min(255, tex[tIdx + 2] * (1 - rim * 0.15) + 250 * rim * 0.68);
          out[oIdx + 3] = 255;
        }
      }
      gbuf.getContext('2d').putImageData(globeImgRef.current, 0, 0);
      ctx.drawImage(gbuf, cx - radius, cy - radius, radius * 2, radius * 2);
    } else {
      const ocean = ctx.createRadialGradient(cx - radius * 0.3, cy - radius * 0.3, radius * 0.1, cx, cy, radius * 1.1);
      ocean.addColorStop(0, '#1e5799');
      ocean.addColorStop(0.6, '#0c2a5a');
      ocean.addColorStop(1, '#071b3b');
      ctx.fillStyle = ocean;
      ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
    }

    const projVec = makeVecProjector(camLat, camLon, radius, cx, cy);

    // Subtle thin country borders over satellite imagery (no opaque fills)
    for (let i = 0; i < worldData.length; i++) {
      const c = worldData[i];
      ctx.strokeStyle = 'rgba(255,255,255,0.26)';
      ctx.lineWidth = 0.85;
      if (!earthTex) {
        const visited = visitedCountries.has(c.iso);
        ctx.fillStyle = visited ? '#4f653e' : '#3b5232';
      }
      for (const ring of c.vecPolys) {
        let vis = false;
        ctx.beginPath();
        let started = false;
        for (let k = 0; k < ring.length; k++) {
          const pt = projVec(ring[k], 0);
          if (pt.z > -0.04) {
            vis = true;
            if (!started) { ctx.moveTo(pt.x, pt.y); started = true; }
            else ctx.lineTo(pt.x, pt.y);
          } else started = false;
        }
        if (vis) { ctx.closePath(); if (!earthTex) ctx.fill(); ctx.stroke(); }
      }
    }
    ctx.restore();

    // Rim
    ctx.strokeStyle = 'rgba(191,226,255,0.55)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.stroke();

    // Routes
    const lastIdx = showAll ? schedule.length - 1 : activeIdx;
    for (let i = 0; i <= lastIdx; i++) {
      const item = schedule[i];
      const isActive = !showAll && i === activeIdx;
      const prog = isActive ? legProg : 1;
      const st = MODE_STYLE[item.leg.mode] || MODE_STYLE.plane;
      const alpha = isActive ? 0.98 : showAll ? 0.58 : clamp(1 - (activeIdx - i) * 0.012, 0.22, 0.72);
      const maxK = item.curve.length - 1;

      const drawPoly = (color, lw, a) => {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = lw;
        ctx.globalAlpha = a;
        ctx.lineCap = 'round';
        ctx.beginPath();
        let started = false;
        for (let k = 0; k <= maxK; k++) {
          if (k > prog * maxK) break;
          const pt = item.curve[k];
          const pp = projVec(pt.v, arcAltitude(item.leg, pt.f));
          if (pp.z > -0.08) {
            if (!started) { ctx.moveTo(pp.x, pp.y); started = true; }
            else ctx.lineTo(pp.x, pp.y);
          } else started = false;
        }
        if (isActive && prog > 0 && prog < 1) {
          const vh = sampleCurveVec(item.curve, prog);
          const ph = projVec(vh, arcAltitude(item.leg, prog));
          if (ph.z > -0.08 && started) ctx.lineTo(ph.x, ph.y);
        }
        ctx.stroke();
        ctx.restore();
      };
      if (isActive) {
        drawPoly(st.casing, st.width * 2.1, 0.85);
        drawPoly(st.color, st.width * 1.15, 0.98);
      } else {
        drawPoly(st.casing, st.width * 1.35, alpha * 0.9);
        drawPoly(st.color, st.width * 0.78, alpha);
      }
    }

    // Active marker & pill with collision avoidance
    if (!showAll && activeIdx >= 0 && activeIdx < schedule.length) {
      const item = schedule[activeIdx];
      const vh = sampleCurveVec(item.curve, legProg);
      const vn = sampleCurveVec(item.curve, Math.min(1, legProg + 0.03));
      const ph = projVec(vh, arcAltitude(item.leg, legProg));
      const pn = projVec(vn, arcAltitude(item.leg, Math.min(1, legProg + 0.03)));
      const st = MODE_STYLE[item.leg.mode] || MODE_STYLE.plane;
      if (ph.z > -0.04) {
        const ang = Math.atan2(pn.y - ph.y, pn.x - ph.x);
        ctx.save();
        ctx.translate(ph.x, ph.y);
        ctx.rotate(ang);
        ctx.fillStyle = st.glow;
        ctx.beginPath(); ctx.arc(0, 0, 12, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.beginPath(); ctx.moveTo(10, 0); ctx.lineTo(-7, -6); ctx.lineTo(-4, 0); ctx.lineTo(-7, 6); ctx.closePath(); ctx.fill();
        ctx.restore();
      }
      const pTo = projVec(item.vTo, 0.01);
      if (pTo.z > 0.08) {
        ctx.save();
        ctx.strokeStyle = 'rgba(255,255,255,0.78)';
        ctx.fillStyle = 'rgba(255,255,255,0.14)';
        ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.arc(pTo.x, pTo.y, 12, 0, Math.PI * 2); ctx.fill(); ctx.stroke();

        const flag = isoToFlag(item.leg.to.country);
        const label = flag ? `${flag} ${item.leg.to.name}` : item.leg.to.name;
        ctx.font = '800 20px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.shadowColor = 'rgba(0,0,0,0.85)';
        ctx.shadowBlur = 8;
        ctx.shadowOffsetY = 2;
        ctx.fillStyle = '#ffffff';
        ctx.fillText(label, clamp(pTo.x, 80, W - 80), clamp(pTo.y - 16, isTall ? 150 : 90, H - (isTall ? 240 : 120)));
        ctx.restore();
      }
    }

    // Overlays
    const scale = Math.min(W, H) / 720;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (p < introEnd) {
      ctx.globalAlpha = easeOutCubic(clamp(p / 0.04));
      ctx.fillStyle = '#38bdf8';
      ctx.font = `800 ${Math.round(22 * scale)}px -apple-system, sans-serif`;
      ctx.fillText('A YEAR IN MOTION', cx, cy - 58 * scale);
      ctx.fillStyle = '#f8fafc';
      ctx.font = `900 ${Math.round(112 * scale)}px -apple-system, sans-serif`;
      ctx.fillText(String(selectedYear).toUpperCase(), cx, cy + 16 * scale);
      ctx.fillStyle = 'rgba(255,255,255,0.94)';
      ctx.font = `700 ${Math.round(20 * scale)}px -apple-system, sans-serif`;
      ctx.fillText(`${summary.modeCounts.plane} Flights • ${summary.trips} Trips • ${summary.countries} Countries • ${summary.cities} Cities`, cx, cy + 92 * scale);
      ctx.globalAlpha = 1;
    } else if (!showAll && activeIdx >= 0) {
      const item = schedule[activeIdx];
      const st = MODE_STYLE[item.leg.mode] || MODE_STYLE.plane;
      ctx.fillStyle = 'rgba(8,16,34,0.82)';
      ctx.strokeStyle = 'rgba(148,195,255,0.22)';
      ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.roundRect(28, 28, W - 56, 74, 18); ctx.fill(); ctx.stroke();
      ctx.textAlign = 'left';
      ctx.fillStyle = '#38bdf8';
      ctx.font = '800 14px -apple-system, sans-serif';
      ctx.fillText(`${selectedYear} • ${item.leg.date || item.leg.dateLabel}`, 48, 52);
      ctx.fillStyle = '#f8fafc';
      ctx.font = '800 22px -apple-system, sans-serif';
      ctx.fillText(item.leg.tripLabel, 48, 78);

      // Bottom bar
      const by = H - 102;
      ctx.fillStyle = 'rgba(8,16,34,0.86)';
      ctx.beginPath(); ctx.roundRect(28, by, W - 56, 74, 18); ctx.fill(); ctx.stroke();
      ctx.fillStyle = st.color;
      ctx.beginPath(); ctx.roundRect(42, by + 18, 76, 38, 10); ctx.fill();
      ctx.fillStyle = '#03101d';
      ctx.textAlign = 'center';
      ctx.font = '900 13px -apple-system, sans-serif';
      ctx.fillText(st.label, 80, by + 37);
      ctx.textAlign = 'left';
      ctx.fillStyle = '#f8fafc';
      ctx.font = '700 18px -apple-system, sans-serif';
      ctx.fillText(`${item.leg.from.name} → ${item.leg.to.name}`, 132, by + 37);
      ctx.textAlign = 'right';
      ctx.fillStyle = '#38bdf8';
      ctx.font = '800 18px -apple-system, sans-serif';
      ctx.fillText(`${Math.round(km).toLocaleString('en-US')} km`, W - 46, by + 37);
    } else {
      ctx.fillStyle = '#38bdf8';
      ctx.font = `800 ${Math.round(18 * scale)}px -apple-system, sans-serif`;
      ctx.fillText(`${selectedYear} TRAVEL WRAPPED`, cx, 46);
      ctx.fillStyle = '#f8fafc';
      ctx.font = `900 ${Math.round(48 * scale)}px -apple-system, sans-serif`;
      ctx.fillText(`${summary.totalKm.toLocaleString('en-US')} km`, cx, 92);
      ctx.fillStyle = '#34d399';
      ctx.font = `700 ${Math.round(18 * scale)}px -apple-system, sans-serif`;
      ctx.fillText(`${summary.earth}× around the Earth • ${summary.trips} Trips • ${summary.countries} Countries • ${summary.legs} Legs`, cx, 128);
    }
  }, [worldData, schedule, selectedYear, summary]);

  // Animation loop
  useEffect(() => {
    if (!playing || !worldData) return;
    lastTsRef.current = null;
    const tick = (ts) => {
      if (lastTsRef.current == null) lastTsRef.current = ts;
      const dt = (ts - lastTsRef.current) / 1000;
      lastTsRef.current = ts;
      const next = (progressRef.current + dt / durationSec) % 1;
      progressRef.current = next;
      setProgress(next);
      drawFrame(next);
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [playing, durationSec, worldData, drawFrame]);

  // Redraw when paused or scrubbing or changing aspect
  useEffect(() => {
    drawFrame(progressRef.current);
  }, [aspect, progress, drawFrame]);

  // Override mutators
  const toggleIgnoreLeg = (id) => {
    const exists = normOverrides.ignoredLegIds.includes(id);
    onUpdateOverrides({
      ...normOverrides,
      ignoredLegIds: exists
        ? normOverrides.ignoredLegIds.filter((x) => x !== id)
        : [...normOverrides.ignoredLegIds, id],
    });
  };

  const setLegMode = (id, mode) => {
    onUpdateOverrides({
      ...normOverrides,
      modeOverrides: { ...normOverrides.modeOverrides, [id]: mode },
    });
  };

  const setLegCorridor = (leg, corridorId) => {
    onUpdateOverrides({
      ...normOverrides,
      corridorOverrides: { ...normOverrides.corridorOverrides, [leg.id]: corridorId },
    });
  };

  const toggleIncludeMode = (mode) => {
    onUpdateOverrides({
      ...normOverrides,
      includeModes: { ...normOverrides.includeModes, [mode]: !normOverrides.includeModes[mode] },
    });
  };

  const markGeocodeFixed = (w) => {
    onUpdateOverrides({
      ...normOverrides,
      geocodeOverrides: {
        ...normOverrides.geocodeOverrides,
        [w.id]: { country: w.expectedCountry },
      },
    });
  };

  // Fast browser-side export via captureStream + MediaRecorder
  const handleRecordVideo = () => {
    const canvas = canvasRef.current;
    if (!canvas || recording) return;
    const stream = canvas.captureStream(30);
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
      ? 'video/webm;codecs=vp9'
      : 'video/webm';
    const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 6_000_000 });
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
    recorder.onstop = () => {
      const blob = new Blob(chunks, { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `travel-${selectedYear}-${aspect.replace(':', 'x')}.webm`;
      a.click();
      URL.revokeObjectURL(url);
      setRecording(false);
      setRecordStatus('Saved locally!');
      setTimeout(() => setRecordStatus(''), 3000);
    };

    setPlaying(false);
    setRecording(true);
    setRecordStatus('Recording...');
    progressRef.current = 0;
    setProgress(0);
    drawFrame(0);
    recorder.start();

    const start = performance.now();
    const recTick = (now) => {
      const p = clamp((now - start) / (durationSec * 1000));
      progressRef.current = p;
      setProgress(p);
      drawFrame(p);
      if (p < 1) {
        requestAnimationFrame(recTick);
      } else {
        setTimeout(() => recorder.stop(), 180);
      }
    };
    requestAnimationFrame(recTick);
  };

  const issueCount =
    issues.duplicates.length +
    issues.conflicts.length +
    issues.geocodeWarnings.filter((w) => !w.resolved).length;

  const filteredLegs = useMemo(() => {
    const q = legFilter.trim().toLowerCase();
    if (!q) return allLegs;
    return allLegs.filter((l) =>
      `${l.date} ${l.from.name} ${l.to.name} ${l.fromCode} ${l.toCode} ${l.tripLabel} ${l.mode}`.toLowerCase().includes(q)
    );
  }, [allLegs, legFilter]);

  const { w: cw, h: ch } = ASPECT_PRESETS[aspect];

  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(2, 6, 18, 0.86)', zIndex: 2000,
      display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem',
    }}>
      <div style={{
        width: 'min(1280px, 96vw)', height: 'min(880px, 94vh)', background: '#0b1222',
        color: '#e2e8f0', borderRadius: '18px', border: '1px solid rgba(148,185,224,0.2)',
        display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 24px 80px rgba(0,0,0,0.65)',
      }}>
        {/* Header */}
        <div style={{
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          padding: '0.85rem 1.25rem', borderBottom: '1px solid rgba(148,185,224,0.16)', flexWrap: 'wrap', gap: '0.75rem',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <span style={{ fontSize: '1.15rem', fontWeight: 700 }}>🎬 Year in Review Studio</span>
            <span style={{ fontSize: '0.75rem', padding: '0.2rem 0.55rem', borderRadius: '999px', background: 'rgba(56,189,248,0.15)', color: '#38bdf8' }}>
              100% Local • Private
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
            <select
              value={selectedYear}
              onChange={(e) => setSelectedYear(e.target.value)}
              style={{ background: '#111b32', color: '#f8fafc', border: '1px solid #334155', borderRadius: '8px', padding: '0.35rem 0.6rem' }}
            >
              {availableYears.map((y) => <option key={y} value={y}>{y}</option>)}
              <option value="all">All Time</option>
            </select>
            <select
              value={durationSec}
              onChange={(e) => setDurationSec(Number(e.target.value))}
              style={{ background: '#111b32', color: '#f8fafc', border: '1px solid #334155', borderRadius: '8px', padding: '0.35rem 0.6rem' }}
            >
              {[15, 25, 40, 60].map((d) => <option key={d} value={d}>{d}s</option>)}
            </select>
            {Object.keys(ASPECT_PRESETS).map((k) => (
              <button
                key={k}
                onClick={() => setAspect(k)}
                style={{
                  background: aspect === k ? '#0ea5e9' : '#111b32',
                  color: aspect === k ? '#03101d' : '#cbd5e1',
                  border: '1px solid #334155', borderRadius: '8px', padding: '0.35rem 0.65rem', cursor: 'pointer', fontWeight: 600,
                }}
              >{k}</button>
            ))}
            <button onClick={onClose} style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: '0.25rem' }}>
              <X size={20} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div style={{ flex: 1, display: 'grid', gridTemplateColumns: '1.1fr 0.9fr', minHeight: 0 }}>
          {/* Left: Live 3D Globe Preview */}
          <div style={{ display: 'flex', flexDirection: 'column', padding: '1rem', gap: '0.75rem', background: '#050914', minHeight: 0 }}>
            <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 0 }}>
              <canvas
                ref={canvasRef}
                width={cw}
                height={ch}
                style={{ maxWidth: '100%', maxHeight: '100%', borderRadius: '14px', border: '1px solid rgba(56,189,248,0.25)' }}
              />
            </div>

            {/* Playback & Export Controls */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
              <button
                onClick={() => setPlaying((v) => !v)}
                disabled={recording}
                style={{
                  background: '#1e293b', color: '#f8fafc', border: '1px solid #334155',
                  borderRadius: '10px', padding: '0.45rem 0.85rem', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '0.35rem',
                }}
              >
                {playing ? <Pause size={15} /> : <Play size={15} />}
                {playing ? 'Pause' : 'Play'}
              </button>
              <input
                type="range" min={0} max={1} step={0.002}
                value={progress}
                onChange={(e) => {
                  const val = parseFloat(e.target.value);
                  setPlaying(false);
                  progressRef.current = val;
                  setProgress(val);
                  drawFrame(val);
                }}
                style={{ flex: 1 }}
              />
              <button
                onClick={handleRecordVideo}
                disabled={recording || !worldData}
                style={{
                  background: '#0ea5e9', color: '#03101d', border: 'none', fontWeight: 700,
                  borderRadius: '10px', padding: '0.5rem 0.95rem', cursor: recording ? 'wait' : 'pointer',
                  display: 'flex', alignItems: 'center', gap: '0.4rem',
                }}
              >
                <Download size={15} /> {recording ? recordStatus : (recordStatus || 'Export Video')}
              </button>
            </div>

            {/* Mode inclusion toggles */}
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <span style={{ fontSize: '0.78rem', color: '#94a3b8' }}>Include:</span>
              {Object.entries(MODE_STYLE).map(([m, st]) => {
                const on = normOverrides.includeModes[m];
                return (
                  <button
                    key={m}
                    onClick={() => toggleIncludeMode(m)}
                    style={{
                      fontSize: '0.75rem', fontWeight: 700, padding: '0.25rem 0.6rem', borderRadius: '999px', cursor: 'pointer',
                      background: on ? st.color : 'transparent',
                      color: on ? '#03101d' : '#64748b',
                      border: `1px solid ${on ? st.color : '#334155'}`,
                    }}
                  >
                    {st.label} ({summary.modeCounts[m] || 0})
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right: Smart Review & Overrides */}
          <div style={{ display: 'flex', flexDirection: 'column', borderLeft: '1px solid rgba(148,185,224,0.16)', minHeight: 0 }}>
            <div style={{ display: 'flex', borderBottom: '1px solid rgba(148,185,224,0.16)' }}>
              {[
                { id: 'issues', label: `Smart Checks (${issueCount})`, icon: AlertTriangle },
                { id: 'legs', label: `Legs & Corridors (${allLegs.length})`, icon: Route },
                { id: 'info', label: 'Overrides', icon: Sliders },
              ].map((tab) => {
                const Icon = tab.icon;
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    onClick={() => setActiveTab(tab.id)}
                    style={{
                      flex: 1, padding: '0.75rem 0.5rem', border: 'none', cursor: 'pointer',
                      background: active ? 'rgba(56,189,248,0.12)' : 'transparent',
                      color: active ? '#38bdf8' : '#94a3b8',
                      borderBottom: active ? '2px solid #38bdf8' : '2px solid transparent',
                      display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '0.35rem',
                      fontSize: '0.8rem', fontWeight: 600,
                    }}
                  >
                    <Icon size={14} /> {tab.label}
                  </button>
                );
              })}
            </div>

            <div style={{ flex: 1, overflowY: 'auto', padding: '0.9rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              {activeTab === 'issues' && (
                <>
                  {issueCount === 0 && (
                    <div style={{ textAlign: 'center', color: '#34d399', padding: '2rem 1rem' }}>
                      <CheckCircle2 size={28} style={{ marginBottom: '0.5rem' }} />
                      <div>No unresolved duplicates, conflicts, or geocode issues!</div>
                    </div>
                  )}

                  {issues.geocodeWarnings.map((w) => (
                    <div key={w.id} style={{ background: '#111b32', border: `1px solid ${w.resolved ? '#10b981' : '#f59e0b'}`, borderRadius: '12px', padding: '0.75rem' }}>
                      <div style={{ fontSize: '0.78rem', fontWeight: 700, color: w.resolved ? '#34d399' : '#fbbf24' }}>
                        {w.resolved ? '✓ GEOCODE FIXED' : '⚠ GEOCODE MISMATCH'}
                      </div>
                      <div style={{ fontSize: '0.88rem', fontWeight: 600, marginTop: '0.2rem' }}>{w.name}</div>
                      <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>{w.address}</div>
                      <div style={{ fontSize: '0.78rem', marginTop: '0.35rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span>TripIt: <b>{w.reportedCountry}</b> → Expected: <b>{w.expectedCountry}</b></span>
                        {!w.resolved && (
                          <button
                            onClick={() => markGeocodeFixed(w)}
                            style={{ background: '#f59e0b', color: '#03101d', border: 'none', borderRadius: '8px', padding: '0.25rem 0.6rem', fontSize: '0.75rem', fontWeight: 700, cursor: 'pointer' }}
                          >
                            Fix Override
                          </button>
                        )}
                      </div>
                    </div>
                  ))}

                  {issues.conflicts.map((c) => (
                    <div key={c.key} style={{ background: '#111b32', border: '1px solid rgba(56,189,248,0.4)', borderRadius: '12px', padding: '0.75rem' }}>
                      <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#38bdf8' }}>
                        ⇄ CONFLICTING DEPARTURES ({c.date} from {c.origin})
                      </div>
                      {c.legs.map((l) => (
                        <div key={l.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '0.45rem', fontSize: '0.82rem', opacity: l.ignored ? 0.5 : 1 }}>
                          <span>{l.fromCode} → {l.toCode} <span style={{ color: '#94a3b8' }}>({l.flightNo})</span></span>
                          <button
                            onClick={() => toggleIgnoreLeg(l.id)}
                            style={{
                              background: l.ignored ? '#1e293b' : '#ef4444',
                              color: l.ignored ? '#cbd5e1' : '#fff',
                              border: 'none', borderRadius: '8px', padding: '0.2rem 0.55rem', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer',
                            }}
                          >
                            {l.ignored ? 'Restore' : 'Ignore'}
                          </button>
                        </div>
                      ))}
                    </div>
                  ))}

                  {issues.duplicates.map((d) => (
                    <div key={d.key} style={{ background: '#111b32', border: '1px solid rgba(192,132,252,0.4)', borderRadius: '12px', padding: '0.75rem' }}>
                      <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#c084fc' }}>
                        ⧉ DUPLICATE ENTRIES ({d.legs[0].date} {d.legs[0].from.name} → {d.legs[0].to.name})
                      </div>
                      {d.legs.map((l) => (
                        <div key={l.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '0.45rem', fontSize: '0.82rem', opacity: l.ignored ? 0.5 : 1 }}>
                          <span>{l.flightNo} ({l.time.slice(0, 5)})</span>
                          <button
                            onClick={() => toggleIgnoreLeg(l.id)}
                            style={{
                              background: l.ignored ? '#1e293b' : '#7c3aed',
                              color: '#fff', border: 'none', borderRadius: '8px', padding: '0.2rem 0.55rem', fontSize: '0.72rem', fontWeight: 700, cursor: 'pointer',
                            }}
                          >
                            {l.ignored ? 'Restore' : 'Ignore'}
                          </button>
                        </div>
                      ))}
                    </div>
                  ))}
                </>
              )}

              {activeTab === 'legs' && (
                <>
                  <input
                    type="text"
                    placeholder="Filter by city, IATA, date, trip, or mode..."
                    value={legFilter}
                    onChange={(e) => setLegFilter(e.target.value)}
                    style={{ background: '#111b32', color: '#f8fafc', border: '1px solid #334155', borderRadius: '8px', padding: '0.45rem 0.7rem', fontSize: '0.82rem' }}
                  />
                  {filteredLegs.map((l) => (
                    <div key={l.id} style={{
                      background: '#111b32', border: '1px solid #1e293b', borderRadius: '10px',
                      padding: '0.55rem 0.65rem', opacity: l.ignored ? 0.45 : 1,
                      display: 'flex', flexDirection: 'column', gap: '0.35rem',
                    }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                        <div style={{ fontSize: '0.82rem', fontWeight: 600 }}>
                          {l.fromCode || l.from.name} → {l.toCode || l.to.name}
                          <span style={{ color: '#64748b', fontWeight: 400, marginLeft: '0.4rem' }}>{l.date}</span>
                        </div>
                        <button
                          onClick={() => toggleIgnoreLeg(l.id)}
                          title={l.ignored ? 'Include leg' : 'Ignore leg'}
                          style={{ background: 'none', border: 'none', color: l.ignored ? '#64748b' : '#38bdf8', cursor: 'pointer' }}
                        >
                          {l.ignored ? <EyeOff size={15} /> : <Eye size={15} />}
                        </button>
                      </div>
                      <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
                        <select
                          value={l.mode}
                          onChange={(e) => setLegMode(l.id, e.target.value)}
                          style={{ background: '#0b1222', color: '#e2e8f0', border: '1px solid #334155', borderRadius: '6px', padding: '0.15rem 0.4rem', fontSize: '0.72rem' }}
                        >
                          {Object.keys(MODE_STYLE).map((m) => <option key={m} value={m}>{m}</option>)}
                        </select>
                        {l.distanceKm > 3500 && l.mode === 'plane' && (
                          <select
                            value={l.corridorId}
                            onChange={(e) => setLegCorridor(l, e.target.value)}
                            style={{ background: '#0b1222', color: '#38bdf8', border: '1px solid #334155', borderRadius: '6px', padding: '0.15rem 0.4rem', fontSize: '0.72rem' }}
                          >
                            {Object.values(CORRIDOR_PRESETS).map((p) => (
                              <option key={p.id} value={p.id}>{p.shortLabel}</option>
                            ))}
                          </select>
                        )}
                        <span style={{ fontSize: '0.72rem', color: '#94a3b8', marginLeft: 'auto' }}>{l.distanceKm.toLocaleString('en-US')} km</span>
                      </div>
                    </div>
                  ))}
                </>
              )}

              {activeTab === 'info' && (
                <div style={{ fontSize: '0.84rem', lineHeight: 1.55, color: '#cbd5e1', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  <div style={{ background: '#111b32', borderRadius: '12px', padding: '0.85rem', border: '1px solid rgba(56,189,248,0.25)' }}>
                    <div style={{ fontWeight: 700, color: '#38bdf8', marginBottom: '0.35rem' }}>Stored in App & Downloaded JSON</div>
                    <div>
                      All overrides (ignored flights, mode fixes, airspace corridors, geocode fixes, and included modes) are automatically saved to your browser and included under <code>travelOverrides</code> whenever you click <b>Export JSON</b> on the dashboard.
                    </div>
                  </div>
                  <div style={{ background: '#111b32', borderRadius: '12px', padding: '0.85rem', border: '1px solid #1e293b' }}>
                    <div><b>Ignored legs:</b> {normOverrides.ignoredLegIds.length}</div>
                    <div><b>Mode overrides:</b> {Object.keys(normOverrides.modeOverrides).length}</div>
                    <div><b>Corridor overrides:</b> {Object.keys(normOverrides.corridorOverrides).length}</div>
                    <div><b>Geocode fixes:</b> {Object.keys(normOverrides.geocodeOverrides).length}</div>
                  </div>
                  <button
                    onClick={() => onUpdateOverrides(normalizeOverrides(null))}
                    style={{ background: '#1e293b', color: '#f87171', border: '1px solid #334155', borderRadius: '8px', padding: '0.5rem', cursor: 'pointer', fontWeight: 600 }}
                  >
                    Reset All Travel Overrides
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default TravelVideoModal;
