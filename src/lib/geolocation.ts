import { haversineDistanceKm } from './timeWib';

export interface GpsPositionResult {
  lat: number;
  lng: number;
  accuracy: number;
  speed: number;
  address: string;
  mockSuspected: boolean;
  mockReason: string;
  timestampMs: number;
}

let lastGpsFix: { lat: number; lng: number; ts: number } | null = null;

export async function reverseGeocodeViaProxy(lat: number, lng: number): Promise<string> {
  try {
    const res = await fetch(`/api/geocode/reverse?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`);
    if (res.status === 429) {
      window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
      return `Koordinat ${lat.toFixed(6)}, ${lng.toFixed(6)}`;
    }
    if (!res.ok) {
      return `Koordinat ${lat.toFixed(6)}, ${lng.toFixed(6)}`;
    }
    const data = (await res.json()) as { address?: string; quotaExceeded?: boolean };
    if (data.quotaExceeded) {
      window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
    }
    return data.address || `Koordinat ${lat.toFixed(6)}, ${lng.toFixed(6)}`;
  } catch {
    return `Koordinat ${lat.toFixed(6)}, ${lng.toFixed(6)}`;
  }
}

export function detectMockLocationHeuristics(
  lat: number,
  lng: number,
  _accuracy: number,
  speedMps: number | null
): { mockSuspected: boolean; mockReason: string } {
  const reasons: string[] = [];

  const now = Date.now();
  if (lastGpsFix && now - lastGpsFix.ts > 3000 && now - lastGpsFix.ts < 300000) {
    const distKm = haversineDistanceKm(lastGpsFix.lat, lastGpsFix.lng, lat, lng);
    const hours = (now - lastGpsFix.ts) / 3600000;
    const calcKmh = hours > 0 ? distKm / hours : 0;
    if (distKm > 10 && calcKmh > 250) {
      reasons.push(`Perpindahan koordinat tidak wajar (${Math.round(calcKmh)} km/jam)`);
    }
  }

  if (speedMps !== null && Number.isFinite(speedMps) && speedMps * 3.6 > 250) {
    reasons.push(`Kecepatan GPS ekstrem (${Math.round(speedMps * 3.6)} km/jam)`);
  }

  lastGpsFix = { lat, lng, ts: now };

  return {
    mockSuspected: reasons.length > 0,
    mockReason: reasons.join('; '),
  };
}

function requestBrowserPosition(options: PositionOptions): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, options);
  });
}

async function buildGpsResult(pos: GeolocationPosition): Promise<GpsPositionResult> {
  const { latitude, longitude, accuracy, speed } = pos.coords;
  const { mockSuspected, mockReason } = detectMockLocationHeuristics(
    latitude,
    longitude,
    accuracy,
    speed
  );
  const address = await reverseGeocodeViaProxy(latitude, longitude);
  return {
    lat: latitude,
    lng: longitude,
    accuracy: Number.isFinite(accuracy) ? Math.round(accuracy) : 0,
    speed: speed && Number.isFinite(speed) ? Math.round(speed * 3.6) : 0,
    address,
    mockSuspected,
    mockReason,
    timestampMs: pos.timestamp || Date.now(),
  };
}

export async function getCurrentGpsPosition(): Promise<GpsPositionResult> {
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    throw new Error('Perangkat atau browser ini tidak mendukung layanan GPS.');
  }

  try {
    const pos = await requestBrowserPosition({
      enableHighAccuracy: true,
      timeout: 7000,
      maximumAge: 15000,
    });
    return await buildGpsResult(pos);
  } catch (err) {
    const geoErr = err as GeolocationPositionError | undefined;
    if (geoErr && geoErr.code === 1) {
      throw new Error('Izin GPS ditolak. Aktifkan izin lokasi pada browser/HP Android Anda.');
    }

    // Fallback ke lokasi jaringan / Wi-Fi saat di dalam ruangan
    try {
      const fallbackPos = await requestBrowserPosition({
        enableHighAccuracy: false,
        timeout: 8000,
        maximumAge: 120000,
      });
      return await buildGpsResult(fallbackPos);
    } catch (fallbackErr) {
      const fbGeoErr = fallbackErr as GeolocationPositionError | undefined;
      if (fbGeoErr && fbGeoErr.code === 1) {
        throw new Error('Izin GPS ditolak. Aktifkan izin lokasi pada browser/HP Android Anda.');
      }
      if (fbGeoErr && fbGeoErr.code === 2) {
        throw new Error('Sinyal lokasi/GPS tidak tersedia. Pastikan GPS atau Lokasi perangkat aktif.');
      }
      throw new Error('Waktu tunggu GPS habis. Pastikan Lokasi/GPS aktif lalu coba lagi.');
    }
  }
}
