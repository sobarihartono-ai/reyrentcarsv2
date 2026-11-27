import { apiRequest } from './apiClient';

export interface OfflineSyncItem {
  id: string;
  action: 'check_in' | 'check_out' | 'trip_point';
  endpoint: string;
  payload: Record<string, unknown>;
  createdAtIso: string;
}

const STORAGE_KEY = 'rey_rent_car_offline_queue_v2';

export function getOfflineQueue(): OfflineSyncItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function enqueueOfflineSync(item: OfflineSyncItem): void {
  const current = getOfflineQueue().filter((x) => x.id !== item.id);
  current.push(item);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current.slice(-50)));
  } catch {
    // Ignore storage quota overflow
  }
}

export async function flushOfflineQueue(): Promise<{ flushed: number; remaining: number }> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { flushed: 0, remaining: getOfflineQueue().length };
  }

  const queue = getOfflineQueue();
  if (queue.length === 0) return { flushed: 0, remaining: 0 };

  const remaining: OfflineSyncItem[] = [];
  let flushed = 0;

  for (const item of queue) {
    try {
      await apiRequest(item.endpoint, {
        method: 'POST',
        body: JSON.stringify(item.payload),
      });
      flushed++;
    } catch {
      remaining.push(item);
    }
  }

  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(remaining));
  } catch {
    // Ignore
  }

  return { flushed, remaining: remaining.length };
}
