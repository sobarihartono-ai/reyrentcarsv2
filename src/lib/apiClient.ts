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
import { handleStaticApiFallback, StaticFallbackError } from './staticBackendFallback';

const TOKEN_KEY = 'rey_rent_car_session_token_v1';

export function getStoredSessionToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function setStoredSessionToken(token: string | null): void {
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
  } catch {
    // Ignore storage restriction
  }
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function runFallback<T>(path: string, options: RequestInit, token: string): Promise<T> {
  try {
    return await handleStaticApiFallback<T>(path, options, token);
  } catch (err) {
    if (err instanceof StaticFallbackError) {
      if (err.status === 401) {
        setStoredSessionToken(null);
      }
      throw new ApiError(err.status, err.message);
    }
    throw err;
  }
}

export async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getStoredSessionToken();

  if (token.startsWith('local.') && path !== '/api/auth/login') {
    return runFallback<T>(path, options, token);
  }

  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (token && !token.startsWith('local.')) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  let res: Response;
  try {
    res = await fetch(path, {
      ...options,
      headers,
      credentials: 'include',
    });
  } catch (err) {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return runFallback<T>(path, options, token);
    }
    throw err;
  }

  const rawText = await res.text().catch(() => '');
  let data = {} as T & { error?: string };
  try {
    data = (rawText ? JSON.parse(rawText) : {}) as T & { error?: string };
  } catch {
    data = {} as T & { error?: string };
  }

  if (res.status === 404 && !data?.error) {
    return runFallback<T>(path, options, token);
  }

  if (!res.ok) {
    if (res.status === 401) {
      setStoredSessionToken(null);
    }
    throw new ApiError(res.status, data?.error || `Permintaan gagal (${res.status})`);
  }
  return data;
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
