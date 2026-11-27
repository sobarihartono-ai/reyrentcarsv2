import React, { useEffect, useRef, useState } from 'react';
import {
  AdvancedMarker,
  APIProvider,
  InfoWindow,
  Map as GoogleMapView,
  useAdvancedMarkerRef,
  useMap,
  useMapsLibrary,
} from '@vis.gl/react-google-maps';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { MapPin, Navigation } from 'lucide-react';
import type { EmployeeLocation, TrackingPoint } from '../types/app';

const ENV_MAPS_API_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '';
const DEFAULT_CENTER = { lat: -6.2088, lng: 106.8456 }; // Jakarta WIB

let cachedRuntimeKey: string | null = ENV_MAPS_API_KEY || null;
let keyFetchPromise: Promise<string> | null = null;

function resolveMapsApiKey(): Promise<string> {
  if (cachedRuntimeKey !== null) {
    return Promise.resolve(cachedRuntimeKey);
  }
  if (!keyFetchPromise) {
    keyFetchPromise = fetch('/api/config/maps', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : { apiKey: '' }))
      .then((data: { apiKey?: string }) => {
        cachedRuntimeKey = typeof data?.apiKey === 'string' ? data.apiKey : '';
        return cachedRuntimeKey;
      })
      .catch(() => {
        cachedRuntimeKey = '';
        return '';
      });
  }
  return keyFetchPromise;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface MapMarkerItem {
  id: string;
  title: string;
  subtitle?: string;
  lat: number;
  lng: number;
  isTracking?: boolean;
  isOnline?: boolean;
  accuracy?: number;
  address?: string;
  lastUpdatedWib?: string;
  mockSuspected?: boolean;
  badgeType?: 'start' | 'end' | 'employee';
}

interface PolylineOverlayProps {
  points: TrackingPoint[];
}

const PolylineOverlay: React.FC<PolylineOverlayProps> = ({ points }) => {
  const map = useMap();
  const mapsLib = useMapsLibrary('maps');
  const coreLib = useMapsLibrary('core');

  useEffect(() => {
    if (!map || !mapsLib || !coreLib || points.length < 2) return;

    const path = points.map((p) => ({ lat: p.lat, lng: p.lng }));
    const polyline = new mapsLib.Polyline({
      path,
      geodesic: true,
      strokeColor: '#D4AF37',
      strokeOpacity: 0.95,
      strokeWeight: 4,
    });
    polyline.setMap(map);

    const bounds = new coreLib.LatLngBounds();
    path.forEach((pt) => bounds.extend(pt));
    map.fitBounds(bounds, 48);

    return () => {
      polyline.setMap(null);
    };
  }, [map, mapsLib, coreLib, points]);

  return null;
};

interface MarkerWithPopupProps {
  item: MapMarkerItem;
}

const MarkerWithPopup: React.FC<MarkerWithPopupProps> = ({ item }) => {
  const [markerRef, marker] = useAdvancedMarkerRef();
  const [open, setOpen] = useState(false);

  const badgeBg =
    item.badgeType === 'start'
      ? 'bg-emerald-600 border-emerald-300 text-white'
      : item.badgeType === 'end'
      ? 'bg-red-600 border-red-300 text-white'
      : item.isTracking
      ? 'bg-[#D4AF37] border-[#FFF3C4] text-[#0B0B0D]'
      : item.isOnline
      ? 'bg-[#18181D] border-[#D4AF37] text-[#F6E08B]'
      : 'bg-zinc-800 border-zinc-500 text-zinc-200';

  return (
    <>
      <AdvancedMarker
        ref={markerRef}
        position={{ lat: item.lat, lng: item.lng }}
        onClick={() => setOpen(true)}
        title={item.title}
      >
        <div className="flex flex-col items-center cursor-pointer group">
          <div
            className={`px-2.5 py-1 rounded-lg border text-[11px] font-bold shadow-lg whitespace-nowrap transition-transform group-hover:scale-105 ${badgeBg}`}
          >
            {item.title}
          </div>
          <div className="w-2.5 h-2.5 rotate-45 -mt-1.5 bg-[#D4AF37] border-r border-b border-black/40" />
        </div>
      </AdvancedMarker>

      {open && marker && (
        <InfoWindow anchor={marker} onCloseClick={() => setOpen(false)} maxWidth={260}>
          <div className="p-1 text-zinc-900 text-xs space-y-1">
            <div className="font-bold text-sm text-zinc-950">{item.title}</div>
            {item.subtitle && <div className="text-zinc-600 font-medium">{item.subtitle}</div>}
            {item.address && <div className="text-zinc-700 leading-snug">{item.address}</div>}
            <div className="font-mono text-[11px] text-zinc-500">
              {item.lat.toFixed(6)}, {item.lng.toFixed(6)}
              {item.accuracy ? ` (±${item.accuracy}m)` : ''}
            </div>
            {item.lastUpdatedWib && (
              <div className="text-[11px] text-zinc-600">Pembaruan: {item.lastUpdatedWib}</div>
            )}
            {item.mockSuspected && (
              <div className="text-[11px] font-semibold text-red-600">
                Peringatan: Indikasi lokasi palsu terdeteksi
              </div>
            )}
          </div>
        </InfoWindow>
      )}
    </>
  );
};

function buildPopupElement(item: MapMarkerItem): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'p-0.5 text-zinc-900 text-xs space-y-1 min-w-[190px]';

  const titleEl = document.createElement('div');
  titleEl.className = 'font-bold text-sm text-zinc-950';
  titleEl.textContent = item.title;
  wrap.appendChild(titleEl);

  if (item.subtitle) {
    const subEl = document.createElement('div');
    subEl.className = 'text-zinc-600 font-medium';
    subEl.textContent = item.subtitle;
    wrap.appendChild(subEl);
  }

  if (item.address) {
    const addrEl = document.createElement('div');
    addrEl.className = 'text-zinc-700 leading-snug';
    addrEl.textContent = item.address;
    wrap.appendChild(addrEl);
  }

  const coordEl = document.createElement('div');
  coordEl.className = 'font-mono text-[11px] text-zinc-500';
  coordEl.textContent = `${item.lat.toFixed(6)}, ${item.lng.toFixed(6)}${
    item.accuracy ? ` (±${item.accuracy}m)` : ''
  }`;
  wrap.appendChild(coordEl);

  if (item.lastUpdatedWib) {
    const updEl = document.createElement('div');
    updEl.className = 'text-[11px] text-zinc-600';
    updEl.textContent = `Pembaruan: ${item.lastUpdatedWib}`;
    wrap.appendChild(updEl);
  }

  if (item.mockSuspected) {
    const warnEl = document.createElement('div');
    warnEl.className = 'text-[11px] font-semibold text-red-600';
    warnEl.textContent = 'Peringatan: Indikasi lokasi palsu terdeteksi';
    wrap.appendChild(warnEl);
  }

  const linkEl = document.createElement('a');
  linkEl.href = `https://www.google.com/maps?q=${encodeURIComponent(`${item.lat},${item.lng}`)}`;
  linkEl.target = '_blank';
  linkEl.rel = 'noopener noreferrer';
  linkEl.className = 'inline-block pt-1 text-[11px] font-semibold text-amber-700 underline';
  linkEl.textContent = 'Buka di Google Maps';
  wrap.appendChild(linkEl);

  return wrap;
}

interface InteractiveOsmMapProps {
  markers: MapMarkerItem[];
  routePoints: TrackingPoint[];
  effectiveCenter: { lat: number; lng: number };
  center?: { lat: number; lng: number };
  zoom: number;
}

const InteractiveOsmMap: React.FC<InteractiveOsmMapProps> = ({
  markers,
  routePoints,
  effectiveCenter,
  center,
  zoom,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const overlayLayerRef = useRef<L.LayerGroup | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || mapRef.current) return;

    const map = L.map(el, {
      center: [effectiveCenter.lat, effectiveCenter.lng],
      zoom,
      zoomControl: true,
      attributionControl: true,
    });

    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);

    const layerGroup = L.layerGroup().addTo(map);
    mapRef.current = map;
    overlayLayerRef.current = layerGroup;

    const resizeTimer = window.setTimeout(() => {
      map.invalidateSize();
    }, 150);

    return () => {
      window.clearTimeout(resizeTimer);
      map.remove();
      mapRef.current = null;
      overlayLayerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !center) return;
    map.setView([center.lat, center.lng], Math.max(map.getZoom(), zoom));
  }, [center, zoom]);

  useEffect(() => {
    const map = mapRef.current;
    const layerGroup = overlayLayerRef.current;
    if (!map || !layerGroup) return;

    layerGroup.clearLayers();

    const boundsCoords: Array<[number, number]> = [];

    if (routePoints.length > 1) {
      const latLngs: Array<[number, number]> = routePoints.map((p) => [p.lat, p.lng]);
      L.polyline(latLngs, {
        color: '#D4AF37',
        weight: 4,
        opacity: 0.95,
      }).addTo(layerGroup);
      latLngs.forEach((pt) => boundsCoords.push(pt));
    }

    for (const item of markers) {
      if (!Number.isFinite(item.lat) || !Number.isFinite(item.lng)) continue;

      const bgStyle =
        item.badgeType === 'start'
          ? 'background:#059669;border-color:#6ee7b7;color:#ffffff;'
          : item.badgeType === 'end'
          ? 'background:#dc2626;border-color:#fca5a5;color:#ffffff;'
          : item.isTracking
          ? 'background:#D4AF37;border-color:#FFF3C4;color:#0B0B0D;'
          : item.isOnline
          ? 'background:#18181D;border-color:#D4AF37;color:#F6E08B;'
          : 'background:#27272a;border-color:#71717a;color:#e4e4e7;';

      const icon = L.divIcon({
        className: 'rrc-osm-marker',
        html: `<div style="display:flex;flex-direction:column;align-items:center;transform:translate(-50%,-100%);cursor:pointer;">
          <div style="${bgStyle}border-width:1.5px;border-style:solid;border-radius:8px;padding:3px 8px;font-size:11px;font-weight:700;white-space:nowrap;box-shadow:0 4px 12px rgba(0,0,0,0.45);">${escapeHtml(
            item.title
          )}</div>
          <div style="width:9px;height:9px;transform:rotate(45deg);margin-top:-5px;background:#D4AF37;border-right:1px solid rgba(0,0,0,0.45);border-bottom:1px solid rgba(0,0,0,0.45);"></div>
        </div>`,
        iconSize: [0, 0],
        iconAnchor: [0, 0],
      });

      const marker = L.marker([item.lat, item.lng], { icon, title: item.title });
      marker.bindPopup(buildPopupElement(item), { maxWidth: 260 });
      marker.addTo(layerGroup);
      boundsCoords.push([item.lat, item.lng]);
    }

    if (!center && boundsCoords.length > 1) {
      map.fitBounds(boundsCoords, { padding: [42, 42], maxZoom: 16 });
    } else if (!center && boundsCoords.length === 1) {
      map.setView(boundsCoords[0], Math.max(zoom, 14));
    }
  }, [markers, routePoints, center, zoom]);

  return <div ref={containerRef} className="w-full h-full z-0" />;
};

interface GoogleMapViewerProps {
  markers: MapMarkerItem[];
  routePoints?: TrackingPoint[];
  heightClass?: string;
  center?: { lat: number; lng: number };
  zoom?: number;
}

export const GoogleMapViewer: React.FC<GoogleMapViewerProps> = ({
  markers,
  routePoints = [],
  heightClass = 'h-[360px]',
  center,
  zoom = 13,
}) => {
  const [apiKey, setApiKey] = useState<string>(cachedRuntimeKey ?? '');
  const [keyResolved, setKeyResolved] = useState<boolean>(cachedRuntimeKey !== null);
  const [googleMapFailed, setGoogleMapFailed] = useState(false);

  useEffect(() => {
    if (cachedRuntimeKey !== null) {
      setApiKey(cachedRuntimeKey);
      setKeyResolved(true);
      return;
    }
    let cancelled = false;
    resolveMapsApiKey().then((k) => {
      if (!cancelled) {
        setApiKey(k);
        setKeyResolved(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onQuotaOrAuthError = () => setGoogleMapFailed(true);
    window.addEventListener('gmp-quota-exceeded', onQuotaOrAuthError);
    return () => window.removeEventListener('gmp-quota-exceeded', onQuotaOrAuthError);
  }, []);

  const effectiveCenter =
    center ||
    (markers.length > 0
      ? { lat: markers[0].lat, lng: markers[0].lng }
      : routePoints.length > 0
      ? { lat: routePoints[0].lat, lng: routePoints[0].lng }
      : DEFAULT_CENTER);

  const useGoogleMaps = keyResolved && Boolean(apiKey) && !googleMapFailed;

  return (
    <div className={`w-full ${heightClass} rounded-2xl overflow-hidden border border-zinc-800 bg-[#121216] relative`}>
      {useGoogleMaps ? (
        <APIProvider apiKey={apiKey} language="id" region="ID" libraries={['marker']}>
          <GoogleMapView
            mapId="DEMO_MAP_ID"
            defaultCenter={effectiveCenter}
            center={center}
            defaultZoom={zoom}
            gestureHandling="greedy"
            disableDefaultUI={false}
            internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
            style={{ width: '100%', height: '100%' }}
          >
            {markers.map((m) => (
              <MarkerWithPopup key={m.id} item={m} />
            ))}
            {routePoints.length > 1 && <PolylineOverlay points={routePoints} />}
          </GoogleMapView>
        </APIProvider>
      ) : (
        <InteractiveOsmMap
          markers={markers}
          routePoints={routePoints}
          effectiveCenter={effectiveCenter}
          center={center}
          zoom={zoom}
        />
      )}

      {markers.length === 0 && routePoints.length === 0 && (
        <div className="pointer-events-none absolute bottom-3 left-3 z-[400] flex items-center gap-2 rounded-lg bg-[#0B0B0D]/90 px-3 py-1.5 text-xs text-zinc-200 border border-zinc-700 shadow-lg">
          <MapPin className="w-3.5 h-3.5 text-[#D4AF37]" />
          <span>Menunggu titik GPS aktif dari pegawai</span>
        </div>
      )}
    </div>
  );
};

export function locationsToMarkers(locations: EmployeeLocation[]): MapMarkerItem[] {
  return locations.map((loc) => ({
    id: loc.employeeId,
    title: loc.employeeName,
    subtitle: loc.isTracking
      ? 'Sedang Dalam Perjalanan'
      : loc.isOnline
      ? 'Online'
      : 'Offline / Terakhir Terpantau',
    lat: loc.lat,
    lng: loc.lng,
    isTracking: loc.isTracking,
    isOnline: loc.isOnline,
    accuracy: loc.accuracy,
    address: loc.address,
    lastUpdatedWib: loc.lastUpdatedWib,
    mockSuspected: loc.mockSuspected,
    badgeType: 'employee',
  }));
}

export const MapLegendBadge: React.FC = () => (
  <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-400">
    <span className="inline-flex items-center gap-1.5">
      <Navigation className="w-3.5 h-3.5 text-[#D4AF37]" />
      <span>Emas: Sedang Dalam Perjalanan</span>
    </span>
    <span className="inline-flex items-center gap-1.5">
      <MapPin className="w-3.5 h-3.5 text-zinc-200" />
      <span>Hitam/Emas: Online</span>
    </span>
    <span className="inline-flex items-center gap-1.5">
      <MapPin className="w-3.5 h-3.5 text-zinc-500" />
      <span>Abu-abu: Offline / Terakhir</span>
    </span>
  </div>
);
