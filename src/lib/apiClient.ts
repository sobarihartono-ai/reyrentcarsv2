import type {
  AdminSettings,
  AppNotification,
  AttendanceRecord,
  AuditLog,
  Employee,
  EmployeeLocation,
  LeaveRequest,
  MonthlyReport,
  TrackingTrip,
  UserProfile,
  WorkSchedule,
} from '../types/app';
import {
  CloudStoreError,
  getStoredCloudSessionToken,
  handleCloudApi,
  setStoredCloudSessionToken,
} from './cloudStore';

export function getStoredSessionToken(): string {
  return getStoredCloudSessionToken();
}

export function setStoredSessionToken(token: string | null): void {
  setStoredCloudSessionToken(token);
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const [pathname] = path.split('?');

  // Server-only utility endpoints (maps key, reverse geocode proxy, server time)
  if (
    pathname === '/api/config/maps' ||
    pathname === '/api/server-time' ||
    pathname === '/api/geocode/reverse'
  ) {
    try {
      const res = await fetch(path, {
        ...options,
        credentials: 'include',
      });
      if (res.status === 404 && pathname === '/api/config/maps') {
        return { apiKey: import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '' } as T;
      }
      if (!res.ok) {
        throw new ApiError(res.status, `Permintaan gagal (${res.status})`);
      }
      return (await res.json()) as T;
    } catch (err) {
      if (pathname === '/api/config/maps') {
        return { apiKey: import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '' } as T;
      }
      if (err instanceof ApiError) throw err;
      throw new ApiError(503, 'Layanan server tidak terjangkau.');
    }
  }

  // All application data & auth operations use shared Cloud Firestore database
  try {
    return await handleCloudApi<T>(path, options);
  } catch (err) {
    if (err instanceof CloudStoreError) {
      if (err.status === 401) {
        setStoredCloudSessionToken(null);
      }
      throw new ApiError(err.status, err.message);
    }
    if (err instanceof Error) {
      try {
        const parsed = JSON.parse(err.message) as { error?: string; operationType?: string; path?: string };
        if (parsed?.error) {
          throw new ApiError(
            500,
            `Gagal menyinkronkan ke cloud (${parsed.operationType || 'data'}): ${parsed.error}`
          );
        }
      } catch (inner) {
        if (inner instanceof ApiError) throw inner;
      }
    }
    throw err;
  }
}

export interface SessionResponse {
  token?: string;
  role: 'admin' | 'employee';
  uid: string;
  username: string;
  displayName: string;
  userProfile: UserProfile | null;
  employee: Employee | null;
  schedule: WorkSchedule;
  settings: AdminSettings;
}

export interface AdminBootstrapData {
  role: 'admin';
  employees: Employee[];
  attendance: AttendanceRecord[];
  locations: EmployeeLocation[];
  trackingHistory: TrackingTrip[];
  leaveRequests: LeaveRequest[];
  notifications: AppNotification[];
  monthlyReports: MonthlyReport[];
  auditLogs: AuditLog[];
  schedule: WorkSchedule;
  settings: AdminSettings;
}

export interface EmployeeBootstrapData {
  role: 'employee';
  employee: Employee;
  attendance: AttendanceRecord[];
  trackingHistory: TrackingTrip[];
  leaveRequests: LeaveRequest[];
  notifications: AppNotification[];
  schedule: WorkSchedule;
  settings: AdminSettings;
}
