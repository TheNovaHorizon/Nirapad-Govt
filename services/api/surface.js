// Interpolated air-quality surface with an uncertainty layer (architecture 8, SHAHR-SAANS).
// Inverse-distance weighting over station means inside a unit's boundary. Every cell carries a value, an
// uncertainty and the number of stations behind it. Cells with no station in range carry no value.
export const SURFACE_METHOD = 'shahr-surface-idw-v1';
export const MIN_STATIONS = 3;
export const IDW_POWER = 2;
export const MAX_STATION_DIST_M = 15000;
export const MAX_CELLS = 10000;
export const WINDOW_HOURS = 24;
// Uncertainty = weighted standard deviation of the contributing station values, plus a distance term:
// relative error grows linearly with the distance to the nearest station, up to DISTANCE_ERROR_AT_MAX.
export const DISTANCE_ERROR_AT_MAX = 0.25;

import { haversineM } from './accessibility.js';

/** Station means over the window ending at `at`. Rows need station_id, lon, lat, value and observed_at. */
export function stationMeans(rows, { at = new Date().toISOString(), valueKey = 'pm25', windowHours = WINDOW_HOURS } = {}) {
  const end = Date.parse(at);
  const start = end - windowHours * 3600000;
  const byStation = new Map();
  let noCoords = 0;
  for (const r of rows) {
    const t = Date.parse(r.observed_at);
    const v = Number(r[valueKey]);
    if (!Number.isFinite(t) || !Number.isFinite(v) || t < start || t > end) continue;
    const lon = Number(r.lon), lat = Number(r.lat);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) { noCoords += 1; continue; }
    const k = String(r.station_id);
    if (!byStation.has(k)) byStation.set(k, { station_id: k, lon, lat, values: [] });
    byStation.get(k).values.push(v);
  }
  const stations = [...byStation.values()].map((s) => ({
    station_id: s.station_id, lon: s.lon, lat: s.lat, readings: s.values.length,
    value: s.values.reduce((a, b) => a + b, 0) / s.values.length,
  }));
  return { stations, rowsWithoutCoordinates: noCoords };
}

/**
 * IDW surface over a bounding box. `inside(lon, lat)` limits cells to the unit. Returns status insufficient_stations
 * when fewer than MIN_STATIONS stations exist, so no surface is drawn from one or two points.
 */
export function idwSurface({ stations, bbox, cols = 20, rows = 20, inside = null, power = IDW_POWER, maxDistM = MAX_STATION_DIST_M }) {
  if (stations.length < MIN_STATIONS) return { status: 'insufficient_stations', stations: stations.length, minStations: MIN_STATIONS, method: SURFACE_METHOD };
  if (cols * rows > MAX_CELLS) return { status: 'too_large', method: SURFACE_METHOD };
  const [x1, y1, x2, y2] = bbox;
  const cells = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const lon = x1 + ((c + 0.5) / cols) * (x2 - x1);
      const lat = y1 + ((r + 0.5) / rows) * (y2 - y1);
      if (inside && !inside(lon, lat)) continue;
      const d = stations.map((s) => haversineM(lon, lat, s.lon, s.lat));
      const nearest = Math.min(...d);
      if (nearest > maxDistM) { cells.push({ lon, lat, value: null, uncertainty: null, nearestM: Math.round(nearest), stationsUsed: 0 }); continue; }
      const within = stations.filter((_, i) => d[i] <= maxDistM);
      const weights = within.map((s) => {
        const di = d[stations.indexOf(s)];
        return di < 1 ? Infinity : 1 / Math.pow(di, power);
      });
      let value;
      if (weights.includes(Infinity)) value = within[weights.indexOf(Infinity)].value;
      else {
        const W = weights.reduce((a, b) => a + b, 0);
        value = within.reduce((acc, s, i) => acc + weights[i] * s.value, 0) / W;
      }
      const W = weights.includes(Infinity) ? 1 : weights.reduce((a, b) => a + b, 0);
      const spread = Math.sqrt(within.reduce((acc, s, i) => acc + (weights.includes(Infinity) ? 0 : weights[i] / W) * (s.value - value) ** 2, 0));
      const distanceTerm = value * DISTANCE_ERROR_AT_MAX * (nearest / maxDistM);
      cells.push({
        lon: round6(lon), lat: round6(lat), value: round2(value),
        uncertainty: round2(Math.sqrt(spread ** 2 + distanceTerm ** 2)),
        nearestM: Math.round(nearest), stationsUsed: within.length,
      });
    }
  }
  return { status: 'ok', method: SURFACE_METHOD, power, maxStationDistanceM: maxDistM, uncertaintyMethod: 'weighted spread plus distance term', cells, stations: stations.length };
}

const round2 = (x) => Math.round(x * 100) / 100;
const round6 = (x) => Math.round(x * 1e6) / 1e6;
