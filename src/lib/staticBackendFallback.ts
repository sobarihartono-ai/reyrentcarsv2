import type {
  AdminSettings,
  AppNotification,
  AttendanceRecord,
  AuditLog,
  Employee,
  EmployeeLocation,
  LeaveRequest,
  MonthlyReport,
  TrackingPoint,
  TrackingTrip,
  UserProfile,
  WorkSchedule,
} from '../types/app';
import { DEFAULT_PRIVACY_POLICY, INITIAL_EMPLOYEES } from './seedData';
import {
  evaluateCheckIn,
  evaluateCheckOut,
  formatMinutesToDuration,
  formatWibDate,
  formatWibFull,
  formatWibTime,
  haversineDistanceKm,
} from './timeWib';

const STORAGE_KEY = 'rey_rent_cars_fallback_db_v1';

interface LocalAdmin {
  uid: string;
  username: string;
  name: string;
  password: string;
  updatedAt: string;
}

interface LocalCredential {
  username: string;
  employeeId: string;
  password: string;
  linkedUid: string;
  mustChangePassword: boolean;
  updatedAt: string;
}

interface LocalDb {
  admins: Record<string, LocalAdmin>;
  users: Record<string, UserProfile>;
  employees: Record<string, Employee>;
  credentials: Record<string, LocalCredential>;
  attendance: Record<string, AttendanceRecord>;
  locations: Record<string, EmployeeLocation>;
  trackingHistory: Record<string, TrackingTrip>;
  leaveRequests: Record<string, LeaveRequest>;
  workSchedules: Record<string, WorkSchedule>;
  notifications: Record<string, AppNotification>;
  monthlyReports: Record<string, MonthlyReport>;
  adminSettings: Record<string, AdminSettings>;
  auditLogs: Record<string, AuditLog>;
}

interface LocalTokenPayload {
  sub: string;
  role: 'admin' | 'employee';
  username: string;
  employeeId?: string;
  exp: number;
}

export class StaticFallbackError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function buildInitialLocalDb(): LocalDb {
  const nowIso = new Date().toISOString();
  const db: LocalDb = {
    admins: {
      usman: {
        uid: 'ADMIN-USMAN',
        username: 'usman',
        name: 'Usman — Direktur REY RENT CARS',
        password: 'Dikunci123',
        updatedAt: nowIso,
      },
    },
    users: {},
    employees: {},
    credentials: {},
    attendance: {},
    locations: {},
    trackingHistory: {},
    leaveRequests: {},
    workSchedules: {
      default: {
        id: 'default',
        name: 'Jadwal Operasional Standar',
        startTime: '08:00',
        endTime: '17:00',
        lateToleranceMinutes: 15,
        breakMinutes: 60,
        breakThresholdHours: 5,
        overtimeMinMinutes: 30,
        requireOvertimeApproval: true,
        timezone: 'Asia/Jakarta',
        updatedAt: nowIso,
      },
    },
    notifications: {},
    monthlyReports: {},
    adminSettings: {
      default: {
        id: 'default',
        companyName: 'REY RENT CARS',
        tagline: 'SMART ATTENDANCE – REALTIME EMPLOYEE MONITORING',
        timezone: 'Asia/Jakarta',
        privacyPolicyText: DEFAULT_PRIVACY_POLICY,
        dataRetentionDays: 365,
        allowMockLocation: false,
        requireConsent: true,
        updatedAt: nowIso,
      },
    },
    auditLogs: {},
  };

  for (const emp of INITIAL_EMPLOYEES) {
    const uid = `USR-${emp.id}`;
    db.employees[emp.id] = {
      id: emp.id,
      employeeCode: emp.employeeCode,
      fullName: emp.fullName,
      username: emp.username,
      email: '',
      phone: emp.phone,
      position: emp.position,
      status: 'active',
      photoUrl: '',
      faceEnrolled: false,
      faceSignature: [],
      linkedUid: uid,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    db.credentials[emp.username] = {
      username: emp.username,
      employeeId: emp.id,
      password: 'Rey@2026',
      linkedUid: uid,
      mustChangePassword: true,
      updatedAt: nowIso,
    };
    db.users[uid] = {
      uid,
      email: `${emp.username}@reyrentcar.local`,
      displayName: emp.fullName,
      role: 'employee',
      employeeId: emp.id,
      username: emp.username,
      consentBiometric: false,
      consentLocation: false,
      updatedAt: nowIso,
    };
  }

  return db;
}

function loadDb(): LocalDb {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as LocalDb;
      if (parsed?.admins?.usman && parsed?.workSchedules?.default && parsed?.adminSettings?.default) {
        return parsed;
      }
    }
  } catch {
    // Ignore storage read errors
  }
  const initial = buildInitialLocalDb();
  saveDb(initial);
  return initial;
}

function saveDb(db: LocalDb): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
  } catch {
    // Ignore quota errors
  }
}

function encodeToken(payload: Omit<LocalTokenPayload, 'exp'>): string {
  const full: LocalTokenPayload = {
    ...payload,
    exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
  };
  return `local.${btoa(unescape(encodeURIComponent(JSON.stringify(full))))}`;
}

function decodeToken(token: string): LocalTokenPayload | null {
  if (!token || !token.startsWith('local.')) return null;
  try {
    const json = decodeURIComponent(escape(atob(token.slice(6))));
    const parsed = JSON.parse(json) as LocalTokenPayload;
    if (!parsed?.sub || !parsed?.role || !parsed?.exp || parsed.exp < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

function requireSession(db: LocalDb, token: string): LocalTokenPayload {
  const session = decodeToken(token);
  if (!session) {
    throw new StaticFallbackError(401, 'Sesi login telah berakhir. Silakan masuk kembali.');
  }
  if (session.role === 'admin') {
    if (!db.admins[session.username]) {
      throw new StaticFallbackError(401, 'Akun admin tidak ditemukan.');
    }
  } else {
    const emp = session.employeeId ? db.employees[session.employeeId] : undefined;
    if (!emp) {
      throw new StaticFallbackError(401, 'Data pegawai tidak ditemukan.');
    }
    if (emp.status === 'inactive') {
      throw new StaticFallbackError(403, 'Akun pegawai dinonaktifkan oleh Direktur/Admin.');
    }
  }
  return session;
}

function pushAudit(
  db: LocalDb,
  actorUid: string,
  actorName: string,
  actorRole: 'admin' | 'employee',
  action: string,
  targetCollection: string,
  targetId: string,
  details: string
) {
  const id = `audit-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const now = new Date();
  db.auditLogs[id] = {
    id,
    actorUid,
    actorEmail: actorName,
    actorRole,
    action,
    targetCollection,
    targetId,
    details: details.slice(0, 390),
    timestampWib: formatWibFull(now),
    createdAt: now.toISOString(),
  };
}

function pushNotification(
  db: LocalDb,
  opts: {
    targetRole: 'admin' | 'employee';
    targetEmployeeId?: string;
    uid: string;
    category: 'check_in' | 'check_out' | 'late' | 'leave' | 'tracking' | 'gps_alert' | 'system';
    title: string;
    message: string;
  }
) {
  const id = `notif-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const now = new Date();
  db.notifications[id] = {
    id,
    targetRole: opts.targetRole,
    targetEmployeeId: opts.targetEmployeeId,
    uid: opts.uid,
    category: opts.category,
    title: opts.title,
    message: opts.message,
    isRead: false,
    createdAtWib: formatWibFull(now),
    createdAt: now.toISOString(),
  };
}

function buildSessionPayload(db: LocalDb, session: LocalTokenPayload) {
  const schedule = db.workSchedules.default;
  const settings = db.adminSettings.default;
  if (session.role === 'admin') {
    const admin = db.admins[session.username];
    return {
      role: 'admin' as const,
      uid: admin.uid,
      username: admin.username,
      displayName: admin.name,
      userProfile: null,
      employee: null,
      schedule,
      settings,
    };
  }
  const emp = session.employeeId ? db.employees[session.employeeId] || null : null;
  const profile = db.users[session.sub] || null;
  return {
    role: 'employee' as const,
    uid: session.sub,
    username: session.username,
    displayName: emp?.fullName || profile?.displayName || session.username,
    userProfile: profile,
    employee: emp,
    schedule,
    settings,
  };
}

export async function handleStaticApiFallback<T>(
  pathWithQuery: string,
  options: RequestInit,
  token: string
): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const [pathname, queryStr = ''] = pathWithQuery.split('?');
  const query = new URLSearchParams(queryStr);

  if (pathname === '/api/config/maps' && method === 'GET') {
    return { apiKey: import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '' } as T;
  }
  const body =
    typeof options.body === 'string' && options.body
      ? (JSON.parse(options.body) as Record<string, unknown>)
      : {};

  const db = loadDb();

  if (pathname === '/api/auth/login' && method === 'POST') {
    const cleanUser = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!cleanUser || !password) {
      throw new StaticFallbackError(400, 'Masukkan username dan kata sandi.');
    }

    const admin = db.admins[cleanUser];
    if (admin) {
      if (password !== admin.password) {
        throw new StaticFallbackError(401, 'Username atau kata sandi salah.');
      }
      const payload = { sub: admin.uid, role: 'admin' as const, username: admin.username };
      const nextToken = encodeToken(payload);
      pushAudit(db, admin.uid, admin.username, 'admin', 'Login Direktur/Admin', 'admins', admin.username, 'Login portal');
      saveDb(db);
      return { token: nextToken, ...buildSessionPayload(db, { ...payload, exp: Date.now() + 86400000 }) } as T;
    }

    const cred = db.credentials[cleanUser];
    if (!cred) {
      throw new StaticFallbackError(401, 'Username belum terdaftar atau kata sandi salah.');
    }
    const emp = db.employees[cred.employeeId];
    if (!emp) {
      throw new StaticFallbackError(401, 'Profil pegawai tidak ditemukan.');
    }
    if (emp.status === 'inactive') {
      throw new StaticFallbackError(403, `Akun ${emp.fullName} sedang dinonaktifkan. Hubungi Direktur/Admin REY RENT CARS.`);
    }
    if (password !== cred.password) {
      throw new StaticFallbackError(401, 'Username atau kata sandi salah.');
    }

    const uid = cred.linkedUid || emp.linkedUid || `USR-${emp.id}`;
    const payload = { sub: uid, role: 'employee' as const, username: cleanUser, employeeId: emp.id };
    const nextToken = encodeToken(payload);
    if (!db.users[uid]) {
      db.users[uid] = {
        uid,
        email: emp.email || `${cleanUser}@reyrentcar.local`,
        displayName: emp.fullName,
        role: 'employee',
        employeeId: emp.id,
        username: cleanUser,
        consentBiometric: false,
        consentLocation: false,
        updatedAt: new Date().toISOString(),
      };
    }
    pushAudit(db, uid, cleanUser, 'employee', 'Login Pegawai', 'employees', emp.id, `${emp.fullName} masuk ke portal`);
    saveDb(db);
    return { token: nextToken, ...buildSessionPayload(db, { ...payload, exp: Date.now() + 86400000 }) } as T;
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    return { ok: true } as T;
  }

  if (pathname === '/api/auth/session' && method === 'GET') {
    const session = requireSession(db, token);
    return buildSessionPayload(db, session) as T;
  }

  if (pathname === '/api/auth/change-password' && method === 'POST') {
    const session = requireSession(db, token);
    const oldPassword = String(body.oldPassword || '');
    const newPassword = String(body.newPassword || '');
    if (newPassword.length < 6 || newPassword.length > 128) {
      throw new StaticFallbackError(400, 'Kata sandi baru minimal 6 karakter.');
    }
    if (session.role === 'admin') {
      const admin = db.admins[session.username];
      if (oldPassword !== admin.password) {
        throw new StaticFallbackError(400, 'Kata sandi lama Admin tidak sesuai.');
      }
      admin.password = newPassword;
      admin.updatedAt = new Date().toISOString();
      pushAudit(db, admin.uid, admin.username, 'admin', 'Ubah Kata Sandi Admin', 'admins', admin.username, 'Kata sandi diperbarui');
      saveDb(db);
      return { ok: true } as T;
    }
    const cred = db.credentials[session.username];
    if (!cred || oldPassword !== cred.password) {
      throw new StaticFallbackError(400, 'Kata sandi lama tidak sesuai.');
    }
    cred.password = newPassword;
    cred.mustChangePassword = false;
    cred.updatedAt = new Date().toISOString();
    pushAudit(db, session.sub, session.username, 'employee', 'Ubah Kata Sandi Pegawai', 'credentials', session.username, 'Pembaruan kata sandi');
    saveDb(db);
    return { ok: true } as T;
  }

  if (pathname === '/api/auth/consent' && method === 'POST') {
    const session = requireSession(db, token);
    const nowIso = new Date().toISOString();
    if (db.users[session.sub]) {
      db.users[session.sub].consentBiometric = true;
      db.users[session.sub].consentLocation = true;
      db.users[session.sub].consentAt = nowIso;
      db.users[session.sub].updatedAt = nowIso;
      saveDb(db);
    }
    return { ok: true, consentAt: nowIso } as T;
  }

  if (pathname === '/api/bootstrap' && method === 'GET') {
    const session = requireSession(db, token);
    const previewEmpId = query.get('previewEmployeeId') || '';
    if (session.role === 'admin' && !previewEmpId) {
      return {
        role: 'admin',
        employees: Object.values(db.employees).sort((a, b) => a.employeeCode.localeCompare(b.employeeCode)),
        attendance: Object.values(db.attendance).sort((a, b) => b.dateWib.localeCompare(a.dateWib)),
        locations: Object.values(db.locations),
        trackingHistory: Object.values(db.trackingHistory).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
        leaveRequests: Object.values(db.leaveRequests).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
        notifications: Object.values(db.notifications)
          .filter((n) => n.targetRole === 'admin')
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
        monthlyReports: Object.values(db.monthlyReports).sort((a, b) => b.monthKey.localeCompare(a.monthKey)),
        auditLogs: Object.values(db.auditLogs).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
        schedule: db.workSchedules.default,
        settings: db.adminSettings.default,
      } as T;
    }

    const empId = session.role === 'admin' && previewEmpId ? previewEmpId : session.employeeId;
    const emp = empId ? db.employees[empId] : undefined;
    if (!emp) throw new StaticFallbackError(404, 'Data pegawai tidak ditemukan.');

    return {
      role: 'employee',
      employee: emp,
      attendance: Object.values(db.attendance)
        .filter((a) => a.employeeId === emp.id)
        .sort((a, b) => b.dateWib.localeCompare(a.dateWib)),
      trackingHistory: Object.values(db.trackingHistory)
        .filter((t) => t.employeeId === emp.id)
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
      leaveRequests: Object.values(db.leaveRequests)
        .filter((l) => l.employeeId === emp.id)
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
      notifications: Object.values(db.notifications)
        .filter((n) => n.targetRole === 'employee' && n.targetEmployeeId === emp.id)
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
      schedule: db.workSchedules.default,
      settings: db.adminSettings.default,
    } as T;
  }

  if (pathname === '/api/attendance/check-in' && method === 'POST') {
    const session = requireSession(db, token);
    const targetEmpId = session.role === 'admin' && body.employeeId ? String(body.employeeId) : session.employeeId;
    const emp = targetEmpId ? db.employees[targetEmpId] : undefined;
    if (!emp) throw new StaticFallbackError(404, 'Data pegawai tidak ditemukan.');

    const gpsInput =
      body.gps && typeof body.gps === 'object' ? (body.gps as Record<string, unknown>) : body;
    const lat = Number(gpsInput.lat);
    const lng = Number(gpsInput.lng);
    const accuracy = typeof gpsInput.accuracy === 'number' ? gpsInput.accuracy : 0;
    const address = typeof gpsInput.address === 'string' ? gpsInput.address : '';
    const mockSuspected = Boolean(gpsInput.mockSuspected);
    const mockReason = typeof gpsInput.mockReason === 'string' ? gpsInput.mockReason : '';

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new StaticFallbackError(400, 'Koordinat GPS wajib tersedia.');
    }

    const settings = db.adminSettings.default;
    if (mockSuspected && !settings.allowMockLocation) {
      throw new StaticFallbackError(403, `Lokasi tidak valid: ${mockReason || 'Terdeteksi indikasi Fake GPS.'}`);
    }

    const now = new Date();
    const dateWib = formatWibDate(now);
    const timeStr = formatWibTime(now);
    const wibDisplay = formatWibFull(now);
    const attId = `att-${emp.id}-${dateWib}`;
    const existing = db.attendance[attId];

    if (existing?.checkInTime && !existing.reClockInApproved) {
      throw new StaticFallbackError(409, 'Anda sudah melakukan Absen Masuk hari ini.');
    }

    const schedule = db.workSchedules.default;
    const evalIn = evaluateCheckIn(now, schedule);
    const resolvedAddress = address || `${lat.toFixed(6)}, ${lng.toFixed(6)}`;

    db.attendance[attId] = {
      id: attId,
      employeeId: emp.id,
      employeeName: emp.fullName,
      uid: emp.linkedUid || session.sub,
      dateWib,
      checkInTime: timeStr,
      checkInEpoch: now.getTime(),
      checkInLat: lat,
      checkInLng: lng,
      checkInAccuracy: Math.round(accuracy || 0),
      checkInAddress: resolvedAddress,
      checkInPhoto: '',
      checkInLivenessScore: 100,
      checkInMockSuspected: mockSuspected,
      checkInMockReason: mockReason || '',
      status: evalIn.status,
      lateMinutes: evalIn.lateMinutes,
      overtimeApproved: existing?.overtimeApproved ?? false,
      reClockInApproved: false,
      createdAt: existing?.createdAt || now.toISOString(),
      updatedAt: now.toISOString(),
    };

    const activeTrips = Object.values(db.trackingHistory).filter(
      (t) => t.employeeId === emp.id && t.status === 'active'
    );
    let tripId = activeTrips[0]?.id || '';
    if (!tripId) {
      tripId = `trip-${emp.id}-${now.getTime()}`;
      const startPt: TrackingPoint = { lat, lng, ts: now.getTime(), wibTime: timeStr, accuracy: Math.round(accuracy || 0) };
      db.trackingHistory[tripId] = {
        id: tripId,
        employeeId: emp.id,
        employeeName: emp.fullName,
        uid: emp.linkedUid || session.sub,
        dateWib,
        purpose: `Absensi & Tugas Harian (${timeStr} WIB)`,
        status: 'active',
        startTimeWib: timeStr,
        startLat: lat,
        startLng: lng,
        startAddress: resolvedAddress,
        distanceKm: 0,
        pointsCount: 1,
        points: [startPt],
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
    }

    db.locations[emp.id] = {
      employeeId: emp.id,
      employeeName: emp.fullName,
      uid: emp.linkedUid || session.sub,
      lat,
      lng,
      accuracy: Math.round(accuracy || 0),
      speed: 0,
      address: resolvedAddress,
      isTracking: true,
      isOnline: true,
      activeTripId: tripId,
      mockSuspected,
      lastUpdatedWib: wibDisplay,
      updatedAt: now.toISOString(),
    };

    pushNotification(db, {
      targetRole: 'admin',
      targetEmployeeId: emp.id,
      uid: emp.linkedUid || session.sub,
      category: evalIn.isLate ? 'late' : 'check_in',
      title: evalIn.isLate ? 'Pegawai Terlambat Masuk (Tracker Aktif)' : 'Pegawai Mulai Absen Masuk',
      message: `${emp.fullName} absen masuk pukul ${timeStr} WIB di ${resolvedAddress}${
        evalIn.isLate ? ` (Terlambat ${evalIn.lateMinutes} menit)` : ''
      }.`,
    });
    pushAudit(db, session.sub, emp.username, session.role, 'Absen Masuk & Tracker Otomatis', 'attendance', attId, `Absen masuk ${timeStr} WIB`);
    saveDb(db);
    return { ok: true, attendance: db.attendance[attId], timeStr } as T;
  }

  if (pathname === '/api/attendance/check-out' && method === 'POST') {
    const session = requireSession(db, token);
    const targetEmpId = session.role === 'admin' && body.employeeId ? String(body.employeeId) : session.employeeId;
    const emp = targetEmpId ? db.employees[targetEmpId] : undefined;
    if (!emp) throw new StaticFallbackError(404, 'Data pegawai tidak ditemukan.');

    const gpsInput =
      body.gps && typeof body.gps === 'object' ? (body.gps as Record<string, unknown>) : body;
    const lat = Number(gpsInput.lat);
    const lng = Number(gpsInput.lng);
    const accuracy = typeof gpsInput.accuracy === 'number' ? gpsInput.accuracy : 0;
    const address = typeof gpsInput.address === 'string' ? gpsInput.address : '';
    const mockSuspected = Boolean(gpsInput.mockSuspected);
    const mockReason = typeof gpsInput.mockReason === 'string' ? gpsInput.mockReason : '';

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new StaticFallbackError(400, 'Koordinat GPS wajib tersedia.');
    }

    const now = new Date();
    const dateWib = formatWibDate(now);
    const timeStr = formatWibTime(now);
    const wibDisplay = formatWibFull(now);
    const attId = `att-${emp.id}-${dateWib}`;
    const existing = db.attendance[attId] || db.attendance[`${emp.id}_${dateWib}`];

    if (!existing?.checkInTime) {
      throw new StaticFallbackError(400, 'Anda belum melakukan Absen Masuk hari ini.');
    }
    if (existing.checkOutTime && !existing.reClockInApproved) {
      throw new StaticFallbackError(409, 'Anda sudah melakukan Absen Pulang hari ini.');
    }

    const schedule = db.workSchedules.default;
    const evalOut = evaluateCheckOut(
      existing.checkInEpoch || now.getTime(),
      now.getTime(),
      existing.lateMinutes || 0,
      schedule,
      Boolean(existing.overtimeApproved)
    );
    const resolvedAddress = address || `${lat.toFixed(6)}, ${lng.toFixed(6)}`;

    db.attendance[attId] = {
      ...existing,
      id: attId,
      checkOutTime: timeStr,
      checkOutEpoch: now.getTime(),
      checkOutLat: lat,
      checkOutLng: lng,
      checkOutAccuracy: Math.round(accuracy || 0),
      checkOutAddress: resolvedAddress,
      checkOutPhoto: '',
      checkOutLivenessScore: 100,
      checkOutMockSuspected: mockSuspected,
      checkOutMockReason: mockReason || '',
      workMinutes: evalOut.workMinutes,
      netWorkMinutes: evalOut.netWorkMinutes,
      breakDeductedMinutes: evalOut.breakDeductedMinutes,
      earlyLeaveMinutes: evalOut.earlyLeaveMinutes,
      overtimeMinutes: evalOut.overtimeMinutes,
      status: evalOut.status,
      updatedAt: now.toISOString(),
    };

    for (const trip of Object.values(db.trackingHistory)) {
      if (trip.employeeId === emp.id && trip.status === 'active') {
        const lastPt = trip.points[trip.points.length - 1];
        const segKm = lastPt ? haversineDistanceKm(lastPt.lat, lastPt.lng, lat, lng) : 0;
        const nextDist = Math.round((trip.distanceKm + segKm) * 100) / 100;
        trip.status = 'completed';
        trip.endTimeWib = timeStr;
        trip.endLat = lat;
        trip.endLng = lng;
        trip.endAddress = resolvedAddress;
        trip.distanceKm = nextDist;
        trip.points = [
          ...trip.points,
          { lat, lng, ts: now.getTime(), wibTime: timeStr, accuracy: Math.round(accuracy || 0) },
        ].slice(-250);
        trip.pointsCount = trip.points.length;
        trip.updatedAt = now.toISOString();
      }
    }

    db.locations[emp.id] = {
      employeeId: emp.id,
      employeeName: emp.fullName,
      uid: emp.linkedUid || session.sub,
      lat,
      lng,
      accuracy: Math.round(accuracy || 0),
      speed: 0,
      address: resolvedAddress,
      isTracking: false,
      isOnline: true,
      activeTripId: '',
      mockSuspected,
      lastUpdatedWib: wibDisplay,
      updatedAt: now.toISOString(),
    };

    pushNotification(db, {
      targetRole: 'admin',
      targetEmployeeId: emp.id,
      uid: emp.linkedUid || session.sub,
      category: 'check_out',
      title: 'Pegawai Absen Pulang',
      message: `${emp.fullName} absen pulang pukul ${timeStr} WIB. Kerja bersih: ${formatMinutesToDuration(evalOut.netWorkMinutes)}.`,
    });
    pushAudit(db, session.sub, emp.username, session.role, 'Absen Pulang', 'attendance', attId, `Absen pulang ${timeStr} WIB`);
    saveDb(db);
    return { ok: true, attendance: db.attendance[attId], timeStr } as T;
  }

  if (pathname === '/api/tracking/auto-ping' && method === 'POST') {
    const session = requireSession(db, token);
    const emp = session.employeeId ? db.employees[session.employeeId] : undefined;
    if (!emp) throw new StaticFallbackError(404, 'Data pegawai tidak ditemukan.');

    const lat = Number(body.lat);
    const lng = Number(body.lng);
    const accuracy = typeof body.accuracy === 'number' ? body.accuracy : 0;
    const speed = typeof body.speed === 'number' ? body.speed : 0;
    const address = typeof body.address === 'string' ? body.address : '';
    const mockSuspected = Boolean(body.mockSuspected);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new StaticFallbackError(400, 'Koordinat GPS tidak valid.');
    }

    const now = new Date();
    const dateWib = formatWibDate(now);
    const timeStr = formatWibTime(now);
    const wibDisplay = formatWibFull(now);
    const attId = `att-${emp.id}-${dateWib}`;
    const todayAtt = db.attendance[attId] || db.attendance[`${emp.id}_${dateWib}`];
    const isWorkingNow = Boolean(todayAtt?.checkInTime && !todayAtt?.checkOutTime);

    let activeTrip = Object.values(db.trackingHistory).find(
      (t) => t.employeeId === emp.id && t.status === 'active'
    );

    if (isWorkingNow) {
      if (!activeTrip) {
        const tripId = `trip-auto-${emp.id}-${now.getTime()}`;
        const startPt: TrackingPoint = { lat, lng, ts: now.getTime(), wibTime: timeStr, accuracy: Math.round(accuracy || 0) };
        db.trackingHistory[tripId] = {
          id: tripId,
          employeeId: emp.id,
          employeeName: emp.fullName,
          uid: emp.linkedUid || session.sub,
          dateWib,
          purpose: 'Tugas Harian (Tracker Otomatis)',
          status: 'active',
          startTimeWib: timeStr,
          startLat: lat,
          startLng: lng,
          startAddress: address || `${lat.toFixed(6)}, ${lng.toFixed(6)}`,
          distanceKm: 0,
          pointsCount: 1,
          points: [startPt],
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        };
        activeTrip = db.trackingHistory[tripId];
      } else {
        const lastPt = activeTrip.points[activeTrip.points.length - 1];
        const segKm = lastPt ? haversineDistanceKm(lastPt.lat, lastPt.lng, lat, lng) : 0;
        if (!lastPt || segKm >= 0.01 || now.getTime() - lastPt.ts >= 12000) {
          activeTrip.distanceKm = Math.round((activeTrip.distanceKm + segKm) * 100) / 100;
          activeTrip.points = [
            ...activeTrip.points,
            { lat, lng, ts: now.getTime(), wibTime: timeStr, accuracy: Math.round(accuracy || 0) },
          ].slice(-250);
          activeTrip.pointsCount = activeTrip.points.length;
          activeTrip.updatedAt = now.toISOString();
        }
      }
    }

    const prevLoc = db.locations[emp.id];
    db.locations[emp.id] = {
      employeeId: emp.id,
      employeeName: emp.fullName,
      uid: emp.linkedUid || session.sub,
      lat,
      lng,
      accuracy: Math.round(accuracy || 0),
      speed: speed ? Math.round(speed * 3.6) : 0,
      address:
        address ||
        (activeTrip ? `Tracker Otomatis · ${activeTrip.purpose}` : prevLoc?.address || `${lat.toFixed(5)}, ${lng.toFixed(5)}`),
      isTracking: Boolean(activeTrip),
      isOnline: true,
      activeTripId: activeTrip?.id || '',
      mockSuspected,
      lastUpdatedWib: wibDisplay,
      updatedAt: now.toISOString(),
    };
    saveDb(db);
    return { ok: true, isTracking: isWorkingNow } as T;
  }

  if (pathname === '/api/employee/presence' && method === 'POST') {
    const session = requireSession(db, token);
    if (session.employeeId && db.locations[session.employeeId]) {
      db.locations[session.employeeId].isOnline = Boolean(body.isOnline);
      db.locations[session.employeeId].updatedAt = new Date().toISOString();
      saveDb(db);
    }
    return { ok: true } as T;
  }

  if (pathname === '/api/leave-requests' && method === 'POST') {
    const session = requireSession(db, token);
    const targetEmpId = session.role === 'admin' && body.employeeId ? String(body.employeeId) : session.employeeId;
    const emp = targetEmpId ? db.employees[targetEmpId] : undefined;
    if (!emp) throw new StaticFallbackError(404, 'Pegawai tidak ditemukan.');

    const type = String(body.type || '') as LeaveRequest['type'];
    const startDate = String(body.startDate || '');
    const endDate = String(body.endDate || '');
    const reason = String(body.reason || '').trim();
    if (!type || !startDate || !endDate || reason.length < 3) {
      throw new StaticFallbackError(400, 'Lengkapi jenis izin, tanggal, dan alasan minimal 3 karakter.');
    }

    const now = new Date();
    const reqId = `leave-${emp.id}-${now.getTime()}`;
    db.leaveRequests[reqId] = {
      id: reqId,
      employeeId: emp.id,
      employeeName: emp.fullName,
      uid: emp.linkedUid || session.sub,
      type,
      startDate,
      endDate,
      reason,
      attachmentName: String(body.attachmentName || ''),
      attachmentType: String(body.attachmentType || ''),
      attachmentData: String(body.attachmentData || ''),
      status: 'pending',
      adminNote: '',
      reviewedBy: '',
      reviewedAt: '',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    pushNotification(db, {
      targetRole: 'admin',
      targetEmployeeId: emp.id,
      uid: emp.linkedUid || session.sub,
      category: 'leave',
      title: `Pengajuan ${type.replace('_', ' ')}`,
      message: `${emp.fullName} mengajukan ${type.replace('_', ' ')} (${startDate} s/d ${endDate}).`,
    });
    saveDb(db);
    return { ok: true, id: reqId } as T;
  }

  if (pathname === '/api/notifications/admin-alert' && method === 'POST') {
    const session = requireSession(db, token);
    const emp = session.employeeId ? db.employees[session.employeeId] : undefined;
    const title = String(body.title || '');
    const message = String(body.message || '');
    if (!title || !message) throw new StaticFallbackError(400, 'Judul dan pesan notifikasi wajib diisi.');
    pushNotification(db, {
      targetRole: 'admin',
      targetEmployeeId: emp?.id,
      uid: session.sub,
      category: (body.category as AppNotification['category']) || 'system',
      title,
      message,
    });
    saveDb(db);
    return { ok: true } as T;
  }

  if (pathname === '/api/employees' && method === 'POST') {
    const session = requireSession(db, token);
    if (session.role !== 'admin') throw new StaticFallbackError(403, 'Akses ditolak.');
    const fullName = String(body.fullName || '').trim();
    const username = String(body.username || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const phone = String(body.phone || '').trim();
    const position = String(body.position || '').trim();
    const status = body.status === 'inactive' ? 'inactive' : 'active';
    const initialPass = String(body.password || '').trim() || 'Rey@2026';

    if (fullName.length < 2 || username.length < 2 || phone.length < 6) {
      throw new StaticFallbackError(400, 'Lengkapi nama lengkap, username valid, dan nomor HP.');
    }
    if (db.admins[username] || db.credentials[username]) {
      throw new StaticFallbackError(409, `Username "${username}" sudah digunakan.`);
    }

    const nextNum = Object.keys(db.employees).length + 1;
    const empId = `EMP-${String(nextNum).padStart(3, '0')}-${Date.now().toString().slice(-3)}`;
    const empCode = `RRC-${String(nextNum).padStart(3, '0')}`;
    const uid = `USR-${empId}`;
    const nowIso = new Date().toISOString();

    db.employees[empId] = {
      id: empId,
      employeeCode: empCode,
      fullName,
      username,
      email: '',
      phone,
      position: position || 'Driver Operasional',
      status,
      photoUrl: '',
      faceEnrolled: false,
      faceSignature: [],
      linkedUid: uid,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    db.credentials[username] = {
      username,
      employeeId: empId,
      password: initialPass,
      linkedUid: uid,
      mustChangePassword: true,
      updatedAt: nowIso,
    };
    db.users[uid] = {
      uid,
      email: `${username}@reyrentcar.local`,
      displayName: fullName,
      role: 'employee',
      employeeId: empId,
      username,
      consentBiometric: false,
      consentLocation: false,
      updatedAt: nowIso,
    };
    saveDb(db);
    return { ok: true, employee: db.employees[empId] } as T;
  }

  const empMatch = pathname.match(/^\/api\/employees\/([^/]+)$/);
  if (empMatch && method === 'PUT') {
    const session = requireSession(db, token);
    if (session.role !== 'admin') throw new StaticFallbackError(403, 'Akses ditolak.');
    const empId = decodeURIComponent(empMatch[1]);
    const emp = db.employees[empId];
    if (!emp) throw new StaticFallbackError(404, 'Pegawai tidak ditemukan.');

    const nowIso = new Date().toISOString();
    emp.fullName = String(body.fullName || emp.fullName).trim();
    emp.phone = String(body.phone || emp.phone).trim();
    emp.position = String(body.position || emp.position).trim();
    emp.status = body.status === 'inactive' ? 'inactive' : 'active';
    emp.updatedAt = nowIso;
    const newPassword = String(body.password || '').trim();
    if (newPassword.length >= 6 && db.credentials[emp.username]) {
      db.credentials[emp.username].password = newPassword;
      db.credentials[emp.username].updatedAt = nowIso;
    }
    saveDb(db);
    return { ok: true, employee: emp } as T;
  }

  if (empMatch && method === 'DELETE') {
    const session = requireSession(db, token);
    if (session.role !== 'admin') throw new StaticFallbackError(403, 'Akses ditolak.');
    const empId = decodeURIComponent(empMatch[1]);
    const emp = db.employees[empId];
    if (!emp) throw new StaticFallbackError(404, 'Pegawai tidak ditemukan.');
    delete db.employees[empId];
    delete db.credentials[emp.username];
    if (emp.linkedUid) delete db.users[emp.linkedUid];
    delete db.locations[empId];
    saveDb(db);
    return { ok: true } as T;
  }

  const resetMatch = pathname.match(/^\/api\/employees\/([^/]+)\/reset-password$/);
  if (resetMatch && method === 'POST') {
    const session = requireSession(db, token);
    if (session.role !== 'admin') throw new StaticFallbackError(403, 'Akses ditolak.');
    const empId = decodeURIComponent(resetMatch[1]);
    const emp = db.employees[empId];
    if (!emp) throw new StaticFallbackError(404, 'Pegawai tidak ditemukan.');
    db.credentials[emp.username] = {
      username: emp.username,
      employeeId: emp.id,
      password: String(body.password || 'Rey@2026'),
      linkedUid: emp.linkedUid || '',
      mustChangePassword: true,
      updatedAt: new Date().toISOString(),
    };
    saveDb(db);
    return { ok: true } as T;
  }

  const leaveReviewMatch = pathname.match(/^\/api\/leave-requests\/([^/]+)\/review$/);
  if (leaveReviewMatch && method === 'POST') {
    const session = requireSession(db, token);
    if (session.role !== 'admin') throw new StaticFallbackError(403, 'Akses ditolak.');
    const reqId = decodeURIComponent(leaveReviewMatch[1]);
    const leave = db.leaveRequests[reqId];
    if (!leave) throw new StaticFallbackError(404, 'Pengajuan izin tidak ditemukan.');
    const decision = body.decision === 'approved' ? 'approved' : 'rejected';
    const adminNote = String(body.adminNote || '').trim();
    leave.status = decision;
    leave.adminNote = adminNote;
    leave.reviewedBy = db.admins[session.username]?.name || 'Direktur REY RENT CARS';
    leave.reviewedAt = formatWibFull(new Date());
    leave.updatedAt = new Date().toISOString();
    pushNotification(db, {
      targetRole: 'employee',
      targetEmployeeId: leave.employeeId,
      uid: leave.uid,
      category: 'leave',
      title: decision === 'approved' ? 'Pengajuan Disetujui' : 'Pengajuan Ditolak',
      message: `Pengajuan ${leave.type.replace('_', ' ')} (${leave.startDate}) ${
        decision === 'approved' ? 'DISETUJUI' : 'DITOLAK'
      }${adminNote ? `. Catatan: ${adminNote}` : ''}`,
    });
    saveDb(db);
    return { ok: true } as T;
  }

  const overtimeMatch = pathname.match(/^\/api\/attendance\/([^/]+)\/approve-overtime$/);
  if (overtimeMatch && method === 'POST') {
    const session = requireSession(db, token);
    if (session.role !== 'admin') throw new StaticFallbackError(403, 'Akses ditolak.');
    const attId = decodeURIComponent(overtimeMatch[1]);
    const att = db.attendance[attId];
    if (!att) throw new StaticFallbackError(404, 'Catatan absensi tidak ditemukan.');
    att.overtimeApproved = true;
    if ((att.overtimeMinutes || 0) > 0) att.status = 'lembur';
    att.updatedAt = new Date().toISOString();
    saveDb(db);
    return { ok: true } as T;
  }

  const reclockMatch = pathname.match(/^\/api\/attendance\/([^/]+)\/allow-reclockin$/);
  if (reclockMatch && method === 'POST') {
    const session = requireSession(db, token);
    if (session.role !== 'admin') throw new StaticFallbackError(403, 'Akses ditolak.');
    const attId = decodeURIComponent(reclockMatch[1]);
    const att = db.attendance[attId];
    if (!att) throw new StaticFallbackError(404, 'Catatan absensi tidak ditemukan.');
    att.reClockInApproved = true;
    att.updatedAt = new Date().toISOString();
    saveDb(db);
    return { ok: true } as T;
  }

  if (pathname === '/api/schedule' && method === 'PUT') {
    const session = requireSession(db, token);
    if (session.role !== 'admin') throw new StaticFallbackError(403, 'Akses ditolak.');
    db.workSchedules.default = {
      ...db.workSchedules.default,
      ...(body as Partial<WorkSchedule>),
      id: 'default',
      timezone: 'Asia/Jakarta',
      updatedAt: new Date().toISOString(),
    };
    saveDb(db);
    return { ok: true, schedule: db.workSchedules.default } as T;
  }

  if (pathname === '/api/settings' && method === 'PUT') {
    const session = requireSession(db, token);
    if (session.role !== 'admin') throw new StaticFallbackError(403, 'Akses ditolak.');
    db.adminSettings.default = {
      ...db.adminSettings.default,
      ...(body as Partial<AdminSettings>),
      id: 'default',
      timezone: 'Asia/Jakarta',
      updatedAt: new Date().toISOString(),
    };
    saveDb(db);
    return { ok: true, settings: db.adminSettings.default } as T;
  }

  if (pathname === '/api/reports/monthly' && method === 'POST') {
    const session = requireSession(db, token);
    if (session.role !== 'admin') throw new StaticFallbackError(403, 'Akses ditolak.');
    const monthKey = String(body.monthKey || '');
    const repId = `rep-${monthKey}`;
    db.monthlyReports[repId] = {
      id: repId,
      monthKey,
      generatedBy: db.admins[session.username]?.name || 'Direktur REY RENT CARS',
      totalEmployees: Number(body.totalEmployees || 0),
      attendanceRate: Number(body.attendanceRate || 0),
      totalHours: Number(body.totalHours || 0),
      summaryText: String(body.summaryText || ''),
      createdAt: new Date().toISOString(),
    };
    saveDb(db);
    return { ok: true } as T;
  }

  const readNotifMatch = pathname.match(/^\/api\/notifications\/([^/]+)\/read$/);
  if (readNotifMatch && method === 'POST') {
    requireSession(db, token);
    const id = decodeURIComponent(readNotifMatch[1]);
    if (db.notifications[id]) {
      db.notifications[id].isRead = true;
      saveDb(db);
    }
    return { ok: true } as T;
  }

  if (pathname === '/api/notifications/read-all' && method === 'POST') {
    const session = requireSession(db, token);
    if (session.role !== 'admin') throw new StaticFallbackError(403, 'Akses ditolak.');
    for (const n of Object.values(db.notifications)) {
      if (n.targetRole === 'admin') n.isRead = true;
    }
    saveDb(db);
    return { ok: true } as T;
  }

  if (pathname === '/api/backup' && method === 'GET') {
    const session = requireSession(db, token);
    if (session.role !== 'admin') throw new StaticFallbackError(403, 'Akses ditolak.');
    return {
      exportedAtWib: formatWibFull(new Date()),
      company: 'REY RENT CARS',
      employees: Object.values(db.employees),
      attendance: Object.values(db.attendance),
      trackingHistory: Object.values(db.trackingHistory),
      leaveRequests: Object.values(db.leaveRequests),
      workSchedule: db.workSchedules.default,
      settings: db.adminSettings.default,
    } as T;
  }

  throw new StaticFallbackError(404, `Endpoint ${pathname} tidak tersedia.`);
}
