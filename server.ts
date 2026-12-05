import crypto from 'crypto';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  createSessionToken,
  getDb,
  hashPassword,
  saveDb,
  verifyPassword,
  verifySessionToken,
  type SessionPayload,
  type StoreDatabase,
} from './server/store.ts';
import type { AttendanceRecord, TrackingPoint, WorkSchedule } from './src/types/app';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const SESSION_COOKIE_NAME = 'rrc_session';

function formatWibParts(date: Date) {
  const wibDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);

  const wibTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);

  const wibDisplay =
    new Intl.DateTimeFormat('id-ID', {
      timeZone: 'Asia/Jakarta',
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(date) + ' WIB';

  return { wibDate, wibTime, wibDisplay };
}

function parseTimeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function getWibTimeMinutes(date: Date): number {
  const { wibTime } = formatWibParts(date);
  return parseTimeToMinutes(wibTime.slice(0, 5));
}

function evaluateCheckInServer(checkInDate: Date, schedule: WorkSchedule) {
  const checkInMin = getWibTimeMinutes(checkInDate);
  const startMin = parseTimeToMinutes(schedule.startTime);
  const diff = checkInMin - startMin;
  const isLate = diff > schedule.lateToleranceMinutes;
  const lateMinutes = diff > 0 ? diff : 0;
  return {
    isLate,
    lateMinutes: isLate ? lateMinutes : 0,
    status: isLate ? ('terlambat' as const) : ('belum_pulang' as const),
  };
}

function evaluateCheckOutServer(
  checkInEpoch: number,
  checkOutEpoch: number,
  lateMinutes: number,
  schedule: WorkSchedule,
  overtimeApproved: boolean
) {
  const rawMinutes = Math.max(0, Math.round((checkOutEpoch - checkInEpoch) / 60000));
  const breakThresholdMins = schedule.breakThresholdHours * 60;
  const breakDeductedMinutes = rawMinutes >= breakThresholdMins ? schedule.breakMinutes : 0;
  const netWorkMinutes = Math.max(0, rawMinutes - breakDeductedMinutes);

  const checkOutDate = new Date(checkOutEpoch);
  const outMin = getWibTimeMinutes(checkOutDate);
  const endMin = parseTimeToMinutes(schedule.endTime);

  const earlyLeaveMinutes = outMin < endMin ? endMin - outMin : 0;
  const rawOvertime = outMin > endMin ? outMin - endMin : 0;
  const overtimeMinutes = rawOvertime >= schedule.overtimeMinMinutes ? rawOvertime : 0;

  let status: 'hadir' | 'terlambat' | 'pulang_cepat' | 'lembur' = 'hadir';
  if (earlyLeaveMinutes > 15) {
    status = 'pulang_cepat';
  } else if (overtimeMinutes > 0 && (!schedule.requireOvertimeApproval || overtimeApproved)) {
    status = 'lembur';
  } else if (lateMinutes > 0) {
    status = 'terlambat';
  }

  return {
    workMinutes: rawMinutes,
    netWorkMinutes,
    breakDeductedMinutes,
    earlyLeaveMinutes,
    overtimeMinutes,
    status,
  };
}

function haversineDistanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}

function formatMinutesToDuration(totalMinutes?: number): string {
  if (totalMinutes === undefined || totalMinutes === null || totalMinutes < 0) return '-';
  const hrs = Math.floor(totalMinutes / 60);
  const mins = Math.round(totalMinutes % 60);
  return `${hrs}j ${mins}m`;
}

function parseCookie(cookieHeader: string | undefined, name: string): string {
  if (!cookieHeader) return '';
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return '';
}

function extractToken(req: Request): string {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return parseCookie(req.headers.cookie, SESSION_COOKIE_NAME);
}

interface AuthedRequest extends Request {
  session?: SessionPayload;
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const token = extractToken(req);
  if (!token) {
    res.status(401).json({ error: 'Sesi login tidak ditemukan. Silakan masuk kembali.' });
    return;
  }
  const session = verifySessionToken(token);
  if (!session) {
    res.status(401).json({ error: 'Sesi login telah berakhir. Silakan masuk kembali.' });
    return;
  }

  const db = getDb();
  if (session.role === 'admin') {
    if (!db.admins[session.username]) {
      res.status(401).json({ error: 'Akun admin tidak ditemukan.' });
      return;
    }
  } else {
    const emp = session.employeeId ? db.employees[session.employeeId] : undefined;
    if (!emp) {
      res.status(401).json({ error: 'Data pegawai tidak ditemukan.' });
      return;
    }
    if (emp.status === 'inactive') {
      res.status(403).json({ error: 'Akun pegawai dinonaktifkan oleh Direktur/Admin.' });
      return;
    }
  }

  req.session = session;
  next();
}

function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!req.session || req.session.role !== 'admin') {
    res.status(403).json({ error: 'Akses ditolak. Fitur ini khusus Direktur/Admin.' });
    return;
  }
  next();
}

function pushAudit(
  db: StoreDatabase,
  actorUid: string,
  actorName: string,
  actorRole: 'admin' | 'employee',
  action: string,
  targetCollection: string,
  targetId: string,
  details: string
) {
  const id = `audit-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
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
    timestampWib: formatWibParts(now).wibDisplay,
    createdAt: now.toISOString(),
  };
}

function pushNotification(
  db: StoreDatabase,
  opts: {
    targetRole: 'admin' | 'employee';
    targetEmployeeId?: string;
    uid: string;
    category: 'check_in' | 'check_out' | 'late' | 'leave' | 'tracking' | 'gps_alert' | 'system';
    title: string;
    message: string;
  }
) {
  const id = `notif-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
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
    createdAtWib: formatWibParts(now).wibDisplay,
    createdAt: now.toISOString(),
  };
}

function buildSessionPayload(db: StoreDatabase, session: SessionPayload) {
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

async function startServer() {
  // Initialize store on boot so default Admin (usman) & 9 employees are ready immediately
  getDb();

  const app = express();
  app.use(express.json({ limit: '6mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'REY RENT CARS API' });
  });

  app.get('/api/config/maps', (_req, res) => {
    const apiKey = process.env.VITE_GOOGLE_MAPS_API_KEY || process.env.GOOGLE_MAPS_API_KEY || '';
    res.setHeader('Cache-Control', 'no-store');
    res.json({ apiKey });
  });

  // Authoritative server clock in WIB (Asia/Jakarta)
  app.get('/api/server-time', (_req, res) => {
    const now = new Date();
    const { wibDate, wibTime, wibDisplay } = formatWibParts(now);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      epochMs: now.getTime(),
      iso: now.toISOString(),
      wibDate,
      wibTime,
      wibDisplay,
      timezone: 'Asia/Jakarta',
    });
  });

  // Cryptographic password hashing & verification endpoints
  app.post('/api/auth/hash-password', (req, res) => {
    const { password, salt } = req.body as { password?: string; salt?: string };
    if (!password || typeof password !== 'string' || password.length < 4 || password.length > 128) {
      res.status(400).json({ error: 'Password minimal 4 karakter.' });
      return;
    }
    const result = hashPassword(password, typeof salt === 'string' ? salt : undefined);
    res.json(result);
  });

  app.post('/api/auth/verify-password', (req, res) => {
    const { password, salt, hash } = req.body as { password?: string; salt?: string; hash?: string };
    if (!password || !salt || !hash) {
      res.status(400).json({ valid: false, error: 'Parameter verifikasi tidak lengkap.' });
      return;
    }
    const valid = verifyPassword(password, salt, hash);
    res.json({ valid });
  });

  // --- AUTHENTICATION (USERNAME & PASSWORD ONLY, NO GOOGLE) ---
  app.post('/api/auth/login', async (req, res) => {
    const cleanUser = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');

    if (!cleanUser || !password) {
      res.status(400).json({ error: 'Masukkan username dan kata sandi.' });
      return;
    }

    const db = getDb();

    // 1. Check Admin account (e.g. usman)
    const admin = db.admins[cleanUser];
    if (admin) {
      const ok = verifyPassword(password, admin.passwordSalt, admin.passwordHash);
      if (!ok) {
        res.status(401).json({ error: 'Username atau kata sandi salah.' });
        return;
      }

      const payload: Omit<SessionPayload, 'exp'> = {
        sub: admin.uid,
        role: 'admin',
        username: admin.username,
      };
      const token = createSessionToken(payload);
      await saveDb((d) => {
        pushAudit(d, admin.uid, admin.username, 'admin', 'Login Direktur/Admin', 'admins', admin.username, `Login berhasil dari portal`);
      });

      res.cookie(SESSION_COOKIE_NAME, token, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });

      res.json({
        token,
        ...buildSessionPayload(db, { ...payload, exp: Date.now() + 86400000 }),
      });
      return;
    }

    // 2. Check Employee credential
    const cred = db.credentials[cleanUser];
    if (!cred) {
      res.status(401).json({ error: 'Username belum terdaftar atau kata sandi salah.' });
      return;
    }

    const emp = db.employees[cred.employeeId];
    if (!emp) {
      res.status(401).json({ error: 'Profil pegawai tidak ditemukan.' });
      return;
    }

    if (emp.status === 'inactive') {
      res.status(403).json({
        error: `Akun ${emp.fullName} sedang dinonaktifkan. Hubungi Direktur/Admin REY RENT CARS.`,
      });
      return;
    }

    const valid = verifyPassword(password, cred.passwordSalt, cred.passwordHash);
    if (!valid) {
      res.status(401).json({ error: 'Username atau kata sandi salah.' });
      return;
    }

    const uid = cred.linkedUid || emp.linkedUid || `USR-${emp.id}`;
    const payload: Omit<SessionPayload, 'exp'> = {
      sub: uid,
      role: 'employee',
      username: cleanUser,
      employeeId: emp.id,
    };
    const token = createSessionToken(payload);

    await saveDb((d) => {
      if (!d.users[uid]) {
        d.users[uid] = {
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
      pushAudit(d, uid, cleanUser, 'employee', 'Login Pegawai', 'employees', emp.id, `${emp.fullName} masuk ke portal`);
    });

    res.cookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });

    const latestDb = getDb();
    res.json({
      token,
      ...buildSessionPayload(latestDb, { ...payload, exp: Date.now() + 86400000 }),
    });
  });

  app.get('/api/auth/session', requireAuth, (req: AuthedRequest, res) => {
    const db = getDb();
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildSessionPayload(db, req.session!));
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    res.json({ ok: true });
  });

  app.post('/api/auth/change-password', requireAuth, async (req: AuthedRequest, res) => {
    const oldPassword = String(req.body?.oldPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    if (newPassword.length < 6 || newPassword.length > 128) {
      res.status(400).json({ error: 'Kata sandi baru minimal 6 karakter.' });
      return;
    }

    const session = req.session!;
    const db = getDb();

    if (session.role === 'admin') {
      const admin = db.admins[session.username];
      if (!verifyPassword(oldPassword, admin.passwordSalt, admin.passwordHash)) {
        res.status(400).json({ error: 'Kata sandi lama Admin tidak sesuai.' });
        return;
      }
      const { hash, salt } = hashPassword(newPassword);
      await saveDb((d) => {
        d.admins[session.username].passwordHash = hash;
        d.admins[session.username].passwordSalt = salt;
        d.admins[session.username].updatedAt = new Date().toISOString();
        pushAudit(d, admin.uid, admin.username, 'admin', 'Ubah Kata Sandi Admin', 'admins', admin.username, 'Kata sandi Direktur/Admin diperbarui');
      });
      res.json({ ok: true });
      return;
    }

    const cred = db.credentials[session.username];
    if (!cred || !verifyPassword(oldPassword, cred.passwordSalt, cred.passwordHash)) {
      res.status(400).json({ error: 'Kata sandi lama tidak sesuai.' });
      return;
    }

    const { hash, salt } = hashPassword(newPassword);
    await saveDb((d) => {
      d.credentials[session.username].passwordHash = hash;
      d.credentials[session.username].passwordSalt = salt;
      d.credentials[session.username].mustChangePassword = false;
      d.credentials[session.username].updatedAt = new Date().toISOString();
      pushAudit(d, session.sub, session.username, 'employee', 'Ubah Kata Sandi Pegawai', 'credentials', session.username, 'Pembaruan kata sandi pegawai');
    });

    res.json({ ok: true });
  });

  app.post('/api/auth/consent', requireAuth, async (req: AuthedRequest, res) => {
    const session = req.session!;
    const nowIso = new Date().toISOString();
    await saveDb((d) => {
      if (d.users[session.sub]) {
        d.users[session.sub].consentBiometric = true;
        d.users[session.sub].consentLocation = true;
        d.users[session.sub].consentAt = nowIso;
        d.users[session.sub].updatedAt = nowIso;
      }
    });
    res.json({ ok: true, consentAt: nowIso });
  });

  // --- BOOTSTRAP DATA (ADMIN OR EMPLOYEE) ---
  app.get('/api/bootstrap', requireAuth, (req: AuthedRequest, res) => {
    const db = getDb();
    const session = req.session!;
    res.setHeader('Cache-Control', 'no-store');

    const previewEmpId = typeof req.query.previewEmployeeId === 'string' ? req.query.previewEmployeeId : '';

    if (session.role === 'admin' && !previewEmpId) {
      const employees = Object.values(db.employees).sort((a, b) =>
        a.employeeCode.localeCompare(b.employeeCode)
      );
      const attendance = Object.values(db.attendance).sort((a, b) =>
        b.dateWib.localeCompare(a.dateWib)
      );
      const locations = Object.values(db.locations);
      const trackingHistory = Object.values(db.trackingHistory).sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
      const leaveRequests = Object.values(db.leaveRequests).sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );
      const notifications = Object.values(db.notifications)
        .filter((n) => n.targetRole === 'admin')
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      const monthlyReports = Object.values(db.monthlyReports).sort((a, b) =>
        b.monthKey.localeCompare(a.monthKey)
      );
      const auditLogs = Object.values(db.auditLogs).sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );

      res.json({
        role: 'admin',
        employees,
        attendance,
        locations,
        trackingHistory,
        leaveRequests,
        notifications,
        monthlyReports,
        auditLogs,
        schedule: db.workSchedules.default,
        settings: db.adminSettings.default,
      });
      return;
    }

    const targetEmployeeId =
      session.role === 'admin' && previewEmpId ? previewEmpId : session.employeeId || '';
    const emp = db.employees[targetEmployeeId];
    if (!emp) {
      res.status(404).json({ error: 'Data pegawai tidak ditemukan.' });
      return;
    }

    const attendance = Object.values(db.attendance)
      .filter((a) => a.employeeId === targetEmployeeId)
      .sort((a, b) => b.dateWib.localeCompare(a.dateWib));
    const trackingHistory = Object.values(db.trackingHistory)
      .filter((t) => t.employeeId === targetEmployeeId)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const leaveRequests = Object.values(db.leaveRequests)
      .filter((l) => l.employeeId === targetEmployeeId)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const notifications = Object.values(db.notifications)
      .filter((n) => n.targetRole === 'employee' && n.targetEmployeeId === targetEmployeeId)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

    res.json({
      role: 'employee',
      employee: emp,
      attendance,
      trackingHistory,
      leaveRequests,
      notifications,
      schedule: db.workSchedules.default,
      settings: db.adminSettings.default,
    });
  });

  // --- EMPLOYEE PORTAL ENDPOINTS ---
  app.post('/api/employee/face-enroll', requireAuth, async (req: AuthedRequest, res) => {
    const session = req.session!;
    const targetEmpId =
      session.role === 'admin' && req.body?.employeeId ? String(req.body.employeeId) : session.employeeId;
    if (!targetEmpId) {
      res.status(400).json({ error: 'ID pegawai tidak valid.' });
      return;
    }

    const { photoData, signature, livenessPassed, challengePrompt, similarityScore } = req.body as {
      photoData?: string;
      signature?: number[];
      livenessPassed?: boolean;
      challengePrompt?: string;
      similarityScore?: number;
    };
    if (!photoData || !Array.isArray(signature)) {
      res.status(400).json({ error: 'Data biometrik wajah tidak lengkap.' });
      return;
    }

    const now = new Date();
    const wibFull = formatWibParts(now).wibDisplay;

    await saveDb((d) => {
      const emp = d.employees[targetEmpId];
      if (!emp) return;
      emp.photoUrl = photoData;
      emp.faceEnrolled = true;
      emp.faceSignature = signature;
      emp.updatedAt = now.toISOString();

      const fvId = `fv-${Date.now()}`;
      d.faceVerification[fvId] = {
        id: fvId,
        employeeId: emp.id,
        uid: emp.linkedUid || session.sub,
        actionType: 'enroll',
        livenessPassed: Boolean(livenessPassed),
        challengePrompt: challengePrompt || '',
        similarityScore: Number(similarityScore || 100),
        photoData,
        timestampWib: wibFull,
        createdAt: now.toISOString(),
      };

      pushAudit(
        d,
        session.sub,
        emp.username,
        session.role,
        'Pendaftaran Wajah Biometrik',
        'employees',
        emp.id,
        `Skor hidup: ${similarityScore || 100}%`
      );
    });

    res.json({ ok: true });
  });

  app.post('/api/attendance/check-in', requireAuth, async (req: AuthedRequest, res) => {
    const session = req.session!;
    const db = getDb();
    const targetEmpId =
      session.role === 'admin' && req.body?.employeeId ? String(req.body.employeeId) : session.employeeId;
    const emp = targetEmpId ? db.employees[targetEmpId] : undefined;
    if (!emp) {
      res.status(404).json({ error: 'Data pegawai tidak ditemukan.' });
      return;
    }

    const bodyObj = (req.body || {}) as Record<string, unknown>;
    const rawGps =
      bodyObj.gps && typeof bodyObj.gps === 'object'
        ? (bodyObj.gps as Record<string, unknown>)
        : bodyObj;

    const gps = {
      lat: Number(rawGps.lat),
      lng: Number(rawGps.lng),
      accuracy: Number(rawGps.accuracy || 0),
      speed: Number(rawGps.speed || 0),
      address: typeof rawGps.address === 'string' ? rawGps.address : '',
      mockSuspected: Boolean(rawGps.mockSuspected),
      mockReason: typeof rawGps.mockReason === 'string' ? rawGps.mockReason : '',
    };

    const { photoData, similarityScore } = bodyObj as {
      photoData?: string;
      similarityScore?: number;
    };

    if (!Number.isFinite(gps.lat) || !Number.isFinite(gps.lng)) {
      res.status(400).json({ error: 'Koordinat GPS tidak valid.' });
      return;
    }

    const now = new Date();
    const { wibDate: dateKey, wibTime: timeStr, wibDisplay: wibFull } = formatWibParts(now);
    const attId = `att-${emp.id}-${dateKey}`;
    const existing = db.attendance[attId];

    if (existing?.checkInTime && !existing?.reClockInApproved) {
      res.status(409).json({ error: 'Anda sudah melakukan absen masuk hari ini.' });
      return;
    }

    const settings = db.adminSettings.default;
    const isLegacyNonSpoofReason =
      gps.mockReason.includes('Selisih jam') ||
      gps.mockReason.includes('Akurasi sangat rendah') ||
      gps.mockReason.includes('Akurasi GPS tepat 0');
    if (gps.mockSuspected && !isLegacyNonSpoofReason && !settings.allowMockLocation) {
      await saveDb((d) => {
        pushNotification(d, {
          targetRole: 'admin',
          targetEmployeeId: emp.id,
          uid: emp.linkedUid || session.sub,
          category: 'gps_alert',
          title: 'Indikasi Lokasi Palsu',
          message: `${emp.fullName} memicu deteksi lokasi palsu: ${gps.mockReason || 'Anomali GPS'}`,
        });
      });
      res.status(403).json({
        error: `Absen masuk ditolak: ${gps.mockReason || 'Terdeteksi manipulasi lokasi GPS.'}`,
      });
      return;
    }

    const schedule = db.workSchedules.default;
    const evalIn = evaluateCheckInServer(now, schedule);

    const record: AttendanceRecord = {
      id: attId,
      employeeId: emp.id,
      employeeName: emp.fullName,
      uid: emp.linkedUid || session.sub,
      dateWib: dateKey,
      checkInTime: timeStr,
      checkInEpoch: now.getTime(),
      checkInLat: gps.lat,
      checkInLng: gps.lng,
      checkInAccuracy: gps.accuracy || 0,
      checkInAddress: gps.address || `${gps.lat.toFixed(6)}, ${gps.lng.toFixed(6)}`,
      checkInPhoto: photoData || '',
      checkInLivenessScore: Number(similarityScore || 95),
      checkInMockSuspected: Boolean(gps.mockSuspected),
      checkInMockReason: gps.mockReason || '',
      status: evalIn.status,
      lateMinutes: evalIn.lateMinutes,
      overtimeApproved: false,
      reClockInApproved: false,
      createdAt: existing?.createdAt || now.toISOString(),
      updatedAt: now.toISOString(),
    };

    await saveDb((d) => {
      d.attendance[attId] = record;

      let activeTrip = Object.values(d.trackingHistory).find(
        (t) => t.employeeId === emp.id && t.status === 'active'
      );

      if (!activeTrip) {
        const tripId = `trip-${emp.id}-${now.getTime()}`;
        activeTrip = {
          id: tripId,
          employeeId: emp.id,
          employeeName: emp.fullName,
          uid: emp.linkedUid || session.sub,
          dateWib: dateKey,
          purpose: `Absensi & Tugas Harian (${timeStr} WIB)`,
          status: 'active',
          startTimeWib: timeStr,
          startLat: gps.lat,
          startLng: gps.lng,
          startAddress: gps.address || `${gps.lat.toFixed(6)}, ${gps.lng.toFixed(6)}`,
          distanceKm: 0,
          pointsCount: 1,
          points: [
            {
              lat: gps.lat,
              lng: gps.lng,
              ts: now.getTime(),
              wibTime: timeStr,
              accuracy: Math.round(gps.accuracy || 0),
            },
          ],
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        };
        d.trackingHistory[tripId] = activeTrip;
      }

      d.locations[emp.id] = {
        employeeId: emp.id,
        employeeName: emp.fullName,
        uid: emp.linkedUid || session.sub,
        lat: gps.lat,
        lng: gps.lng,
        accuracy: Math.round(gps.accuracy || 0),
        speed: gps.speed ? Math.round(gps.speed * 3.6) : 0,
        address: gps.address || `${gps.lat.toFixed(5)}, ${gps.lng.toFixed(5)}`,
        isTracking: true,
        isOnline: true,
        activeTripId: activeTrip.id,
        mockSuspected: Boolean(gps.mockSuspected),
        lastUpdatedWib: wibFull,
        updatedAt: now.toISOString(),
      };

      pushNotification(d, {
        targetRole: 'admin',
        targetEmployeeId: emp.id,
        uid: emp.linkedUid || session.sub,
        category: evalIn.isLate ? 'late' : 'check_in',
        title: evalIn.isLate ? 'Pegawai Terlambat Masuk (Tracker Aktif)' : 'Pegawai Mulai Absen Masuk',
        message: `${emp.fullName} mulai absen pukul ${timeStr} WIB${
          evalIn.isLate ? ` (Terlambat ${evalIn.lateMinutes} menit)` : ''
        }. Tracker lokasi otomatis aktif di ${gps.address || `${gps.lat.toFixed(5)}, ${gps.lng.toFixed(5)}`}.`,
      });

      pushAudit(
        d,
        session.sub,
        emp.username,
        session.role,
        'Absen Masuk & Tracker Otomatis',
        'attendance',
        attId,
        `Masuk ${timeStr} WIB (${gps.lat.toFixed(5)}, ${gps.lng.toFixed(5)})`
      );
    });

    res.json({ ok: true, timeStr, record });
  });

  app.post('/api/attendance/check-out', requireAuth, async (req: AuthedRequest, res) => {
    const session = req.session!;
    const db = getDb();
    const targetEmpId =
      session.role === 'admin' && req.body?.employeeId ? String(req.body.employeeId) : session.employeeId;
    const emp = targetEmpId ? db.employees[targetEmpId] : undefined;
    if (!emp) {
      res.status(404).json({ error: 'Data pegawai tidak ditemukan.' });
      return;
    }

    const now = new Date();
    const { wibDate: dateKey, wibTime: timeStr, wibDisplay: wibFull } = formatWibParts(now);
    const attId = `att-${emp.id}-${dateKey}`;
    const existing = db.attendance[attId];

    if (!existing || !existing.checkInEpoch) {
      res.status(400).json({ error: 'Anda belum melakukan absen masuk hari ini.' });
      return;
    }
    if (existing.checkOutTime && !existing.reClockInApproved) {
      res.status(409).json({ error: 'Anda sudah melakukan absen pulang hari ini.' });
      return;
    }

    const bodyObj = (req.body || {}) as Record<string, unknown>;
    const rawGps =
      bodyObj.gps && typeof bodyObj.gps === 'object'
        ? (bodyObj.gps as Record<string, unknown>)
        : bodyObj;

    const gps = {
      lat: Number(rawGps.lat),
      lng: Number(rawGps.lng),
      accuracy: Number(rawGps.accuracy || 0),
      speed: Number(rawGps.speed || 0),
      address: typeof rawGps.address === 'string' ? rawGps.address : '',
      mockSuspected: Boolean(rawGps.mockSuspected),
      mockReason: typeof rawGps.mockReason === 'string' ? rawGps.mockReason : '',
    };

    const { photoData, similarityScore } = bodyObj as {
      photoData?: string;
      similarityScore?: number;
    };

    if (!Number.isFinite(gps.lat) || !Number.isFinite(gps.lng)) {
      res.status(400).json({ error: 'Koordinat GPS tidak valid.' });
      return;
    }

    const schedule = db.workSchedules.default;
    const evalOut = evaluateCheckOutServer(
      existing.checkInEpoch,
      now.getTime(),
      existing.lateMinutes || 0,
      schedule,
      Boolean(existing.overtimeApproved)
    );

    await saveDb((d) => {
      const att = d.attendance[attId];
      if (!att) return;
      att.checkOutTime = timeStr;
      att.checkOutEpoch = now.getTime();
      att.checkOutLat = gps.lat;
      att.checkOutLng = gps.lng;
      att.checkOutAccuracy = gps.accuracy || 0;
      att.checkOutAddress = gps.address || `${gps.lat.toFixed(6)}, ${gps.lng.toFixed(6)}`;
      att.checkOutPhoto = photoData || '';
      att.checkOutLivenessScore = Number(similarityScore || 100);
      att.checkOutMockSuspected = Boolean(gps.mockSuspected);
      att.checkOutMockReason = gps.mockReason || '';
      att.status = evalOut.status;
      att.workMinutes = evalOut.workMinutes;
      att.netWorkMinutes = evalOut.netWorkMinutes;
      att.breakDeductedMinutes = evalOut.breakDeductedMinutes;
      att.earlyLeaveMinutes = evalOut.earlyLeaveMinutes;
      att.overtimeMinutes = evalOut.overtimeMinutes;
      att.reClockInApproved = false;
      att.updatedAt = now.toISOString();

      let completedDistance = 0;
      for (const t of Object.values(d.trackingHistory)) {
        if (t.employeeId === emp.id && t.status === 'active') {
          const lastPt = t.points[t.points.length - 1];
          const finalSeg = lastPt ? haversineDistanceKm(lastPt.lat, lastPt.lng, gps.lat, gps.lng) : 0;
          const totalDist = Math.round((t.distanceKm + finalSeg) * 100) / 100;
          t.status = 'completed';
          t.endTimeWib = timeStr;
          t.endLat = gps.lat;
          t.endLng = gps.lng;
          t.endAddress = gps.address || `${gps.lat.toFixed(5)}, ${gps.lng.toFixed(5)}`;
          t.distanceKm = totalDist;
          t.points = [
            ...t.points,
            {
              lat: gps.lat,
              lng: gps.lng,
              ts: now.getTime(),
              wibTime: timeStr,
              accuracy: Math.round(gps.accuracy || 0),
            },
          ].slice(-250);
          t.pointsCount = t.points.length;
          t.updatedAt = now.toISOString();
          completedDistance = totalDist;
        }
      }

      d.locations[emp.id] = {
        employeeId: emp.id,
        employeeName: emp.fullName,
        uid: emp.linkedUid || session.sub,
        lat: gps.lat,
        lng: gps.lng,
        accuracy: Math.round(gps.accuracy || 0),
        speed: 0,
        address: gps.address || `${gps.lat.toFixed(5)}, ${gps.lng.toFixed(5)}`,
        isTracking: false,
        isOnline: true,
        activeTripId: '',
        mockSuspected: Boolean(gps.mockSuspected),
        lastUpdatedWib: wibFull,
        updatedAt: now.toISOString(),
      };

      pushNotification(d, {
        targetRole: 'admin',
        targetEmployeeId: emp.id,
        uid: emp.linkedUid || session.sub,
        category: 'check_out',
        title: 'Pegawai Absen Pulang',
        message: `${emp.fullName} absen pulang pukul ${timeStr} WIB. Kerja bersih: ${formatMinutesToDuration(
          evalOut.netWorkMinutes
        )}${completedDistance > 0 ? ` · Jarak tracker: ${completedDistance} km` : ''}.`,
      });

      pushAudit(d, session.sub, emp.username, session.role, 'Absen Pulang & Tracker Selesai', 'attendance', attId, `Pulang ${timeStr} WIB`);
    });

    res.json({ ok: true, timeStr, record: getDb().attendance[attId] });
  });

  // --- AUTOMATIC GPS TRACKER PING (TANPA KLIK) ---
  app.post('/api/tracking/auto-ping', requireAuth, async (req: AuthedRequest, res) => {
    const session = req.session!;
    const db = getDb();
    const targetEmpId =
      session.role === 'admin' && req.body?.employeeId ? String(req.body.employeeId) : session.employeeId;
    const emp = targetEmpId ? db.employees[targetEmpId] : undefined;
    if (!emp) {
      res.status(404).json({ error: 'Pegawai tidak ditemukan.' });
      return;
    }

    const { lat, lng, accuracy, speed, address, mockSuspected } = req.body as {
      lat?: number;
      lng?: number;
      accuracy?: number;
      speed?: number;
      address?: string;
      mockSuspected?: boolean;
    };

    if (typeof lat !== 'number' || typeof lng !== 'number') {
      res.status(400).json({ error: 'Koordinat tidak valid.' });
      return;
    }

    const now = new Date();
    const { wibDate, wibTime, wibDisplay } = formatWibParts(now);
    const attId = `att-${emp.id}-${wibDate}`;
    const todayAtt = db.attendance[attId];
    const isWorkingNow = Boolean(todayAtt?.checkInEpoch && !todayAtt?.checkOutTime);

    await saveDb((d) => {
      let activeTrip = Object.values(d.trackingHistory).find(
        (t) => t.employeeId === emp.id && t.status === 'active'
      );

      // If employee already checked in today but has no active trip yet, auto-start one
      if (!activeTrip && isWorkingNow) {
        const tripId = `trip-${emp.id}-${now.getTime()}`;
        activeTrip = {
          id: tripId,
          employeeId: emp.id,
          employeeName: emp.fullName,
          uid: emp.linkedUid || session.sub,
          dateWib: wibDate,
          purpose: `Absensi & Tugas Harian (${todayAtt?.checkInTime || wibTime} WIB)`,
          status: 'active',
          startTimeWib: todayAtt?.checkInTime || wibTime,
          startLat: todayAtt?.checkInLat || lat,
          startLng: todayAtt?.checkInLng || lng,
          startAddress: todayAtt?.checkInAddress || address || `${lat.toFixed(6)}, ${lng.toFixed(6)}`,
          distanceKm: 0,
          pointsCount: 1,
          points: [
            {
              lat: todayAtt?.checkInLat || lat,
              lng: todayAtt?.checkInLng || lng,
              ts: todayAtt?.checkInEpoch || now.getTime(),
              wibTime: todayAtt?.checkInTime || wibTime,
              accuracy: Math.round(todayAtt?.checkInAccuracy || accuracy || 0),
            },
          ],
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        };
        d.trackingHistory[tripId] = activeTrip;
      }

      if (activeTrip) {
        const lastPt = activeTrip.points[activeTrip.points.length - 1];
        const segKm = lastPt ? haversineDistanceKm(lastPt.lat, lastPt.lng, lat, lng) : 0;
        const elapsedMs = lastPt ? now.getTime() - lastPt.ts : 999999;

        if (segKm >= 0.01 || elapsedMs >= 20000) {
          activeTrip.distanceKm = Math.round((activeTrip.distanceKm + segKm) * 100) / 100;
          activeTrip.points = [
            ...activeTrip.points,
            {
              lat,
              lng,
              ts: now.getTime(),
              wibTime,
              accuracy: Math.round(accuracy || 0),
            },
          ].slice(-250);
          activeTrip.pointsCount = activeTrip.points.length;
          activeTrip.updatedAt = now.toISOString();
        }
      }

      const prevLoc = d.locations[emp.id];
      d.locations[emp.id] = {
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
        mockSuspected: Boolean(mockSuspected),
        lastUpdatedWib: wibDisplay,
        updatedAt: now.toISOString(),
      };
    });

    res.json({ ok: true, isTracking: isWorkingNow });
  });

  // --- GPS TRACKER PERJALANAN ---
  app.post('/api/tracking/start', requireAuth, async (req: AuthedRequest, res) => {
    const session = req.session!;
    const db = getDb();
    const targetEmpId =
      session.role === 'admin' && req.body?.employeeId ? String(req.body.employeeId) : session.employeeId;
    const emp = targetEmpId ? db.employees[targetEmpId] : undefined;
    if (!emp) {
      res.status(404).json({ error: 'Data pegawai tidak ditemukan.' });
      return;
    }

    const purpose = String(req.body?.purpose || '').trim();
    const { lat, lng, accuracy, speed, address, mockSuspected } = req.body as {
      lat: number;
      lng: number;
      accuracy?: number;
      speed?: number;
      address?: string;
      mockSuspected?: boolean;
    };

    if (purpose.length < 3 || typeof lat !== 'number' || typeof lng !== 'number') {
      res.status(400).json({ error: 'Tujuan perjalanan dan koordinat GPS wajib diisi.' });
      return;
    }

    const now = new Date();
    const { wibDate, wibTime, wibDisplay } = formatWibParts(now);
    const tripId = `trip-${emp.id}-${Date.now()}`;
    const startPoint: TrackingPoint = {
      lat,
      lng,
      ts: now.getTime(),
      wibTime,
      accuracy: Math.round(accuracy || 0),
    };

    await saveDb((d) => {
      d.trackingHistory[tripId] = {
        id: tripId,
        employeeId: emp.id,
        employeeName: emp.fullName,
        uid: emp.linkedUid || session.sub,
        dateWib: wibDate,
        purpose,
        status: 'active',
        startTimeWib: wibTime,
        startLat: lat,
        startLng: lng,
        startAddress: address || `${lat.toFixed(6)}, ${lng.toFixed(6)}`,
        distanceKm: 0,
        pointsCount: 1,
        points: [startPoint],
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };

      d.locations[emp.id] = {
        employeeId: emp.id,
        employeeName: emp.fullName,
        uid: emp.linkedUid || session.sub,
        lat,
        lng,
        accuracy: Math.round(accuracy || 0),
        speed: speed || 0,
        address: address || '',
        isTracking: true,
        isOnline: true,
        activeTripId: tripId,
        mockSuspected: Boolean(mockSuspected),
        lastUpdatedWib: wibDisplay,
        updatedAt: now.toISOString(),
      };

      pushNotification(d, {
        targetRole: 'admin',
        targetEmployeeId: emp.id,
        uid: emp.linkedUid || session.sub,
        category: 'tracking',
        title: 'Pelacakan Perjalanan Dimulai',
        message: `${emp.fullName} memulai perjalanan: "${purpose}" dari ${address || '-'}.`,
      });

      pushAudit(d, session.sub, emp.username, session.role, 'Mulai Tracker Perjalanan', 'trackingHistory', tripId, purpose);
    });

    res.json({ ok: true, trip: getDb().trackingHistory[tripId] });
  });

  app.post('/api/tracking/:tripId/point', requireAuth, async (req: AuthedRequest, res) => {
    const session = req.session!;
    const tripId = String(req.params.tripId);
    const db = getDb();
    const trip = db.trackingHistory[tripId];
    if (!trip || trip.status !== 'active') {
      res.status(404).json({ error: 'Sesi perjalanan aktif tidak ditemukan.' });
      return;
    }

    if (session.role !== 'admin' && trip.employeeId !== session.employeeId) {
      res.status(403).json({ error: 'Tidak memiliki akses ke sesi perjalanan ini.' });
      return;
    }

    const { lat, lng, accuracy, speed, mockSuspected } = req.body as {
      lat: number;
      lng: number;
      accuracy?: number;
      speed?: number;
      mockSuspected?: boolean;
    };
    if (typeof lat !== 'number' || typeof lng !== 'number') {
      res.status(400).json({ error: 'Koordinat tidak valid.' });
      return;
    }

    const now = new Date();
    const { wibTime, wibDisplay } = formatWibParts(now);

    await saveDb((d) => {
      const t = d.trackingHistory[tripId];
      if (!t || t.status !== 'active') return;
      const lastPt = t.points[t.points.length - 1];
      const segKm = lastPt ? haversineDistanceKm(lastPt.lat, lastPt.lng, lat, lng) : 0;
      t.distanceKm = Math.round((t.distanceKm + segKm) * 100) / 100;
      t.pointsCount += 1;
      t.points = [
        ...t.points,
        {
          lat,
          lng,
          ts: now.getTime(),
          wibTime,
          accuracy: Math.round(accuracy || 0),
        },
      ].slice(-250);
      t.updatedAt = now.toISOString();

      d.locations[t.employeeId] = {
        employeeId: t.employeeId,
        employeeName: t.employeeName,
        uid: t.uid,
        lat,
        lng,
        accuracy: Math.round(accuracy || 0),
        speed: speed ? Math.round(speed * 3.6) : 0,
        address: `Pelacakan Aktif · ${t.purpose}`,
        isTracking: true,
        isOnline: true,
        activeTripId: t.id,
        mockSuspected: Boolean(mockSuspected),
        lastUpdatedWib: wibDisplay,
        updatedAt: now.toISOString(),
      };
    });

    res.json({ ok: true, trip: getDb().trackingHistory[tripId] });
  });

  app.post('/api/tracking/:tripId/stop', requireAuth, async (req: AuthedRequest, res) => {
    const session = req.session!;
    const tripId = String(req.params.tripId);
    const db = getDb();
    const trip = db.trackingHistory[tripId];
    if (!trip) {
      res.status(404).json({ error: 'Sesi perjalanan tidak ditemukan.' });
      return;
    }
    if (session.role !== 'admin' && trip.employeeId !== session.employeeId) {
      res.status(403).json({ error: 'Tidak memiliki akses.' });
      return;
    }

    const { lat, lng, address } = req.body as { lat?: number; lng?: number; address?: string };
    const now = new Date();
    const { wibTime, wibDisplay } = formatWibParts(now);

    await saveDb((d) => {
      const t = d.trackingHistory[tripId];
      if (!t) return;
      const lastPt = t.points[t.points.length - 1];
      const endLat = typeof lat === 'number' ? lat : lastPt?.lat ?? t.startLat;
      const endLng = typeof lng === 'number' ? lng : lastPt?.lng ?? t.startLng;
      const finalSeg = lastPt ? haversineDistanceKm(lastPt.lat, lastPt.lng, endLat, endLng) : 0;
      const totalDist = Math.round((t.distanceKm + finalSeg) * 100) / 100;
      const endAddress = address || t.startAddress || `${endLat.toFixed(5)}, ${endLng.toFixed(5)}`;

      t.status = 'completed';
      t.endTimeWib = wibTime;
      t.endLat = endLat;
      t.endLng = endLng;
      t.endAddress = endAddress;
      t.distanceKm = totalDist;
      t.updatedAt = now.toISOString();

      d.locations[t.employeeId] = {
        employeeId: t.employeeId,
        employeeName: t.employeeName,
        uid: t.uid,
        lat: endLat,
        lng: endLng,
        accuracy: 15,
        speed: 0,
        address: endAddress,
        isTracking: false,
        isOnline: true,
        activeTripId: '',
        mockSuspected: false,
        lastUpdatedWib: wibDisplay,
        updatedAt: now.toISOString(),
      };

      pushNotification(d, {
        targetRole: 'admin',
        targetEmployeeId: t.employeeId,
        uid: t.uid,
        category: 'tracking',
        title: 'Tracker Perjalanan Dihentikan',
        message: `${t.employeeName} mengakhiri perjalanan (${totalDist} km) di ${endAddress}.`,
      });

      pushAudit(d, session.sub, t.employeeName, session.role, 'Hentikan Tracker Perjalanan', 'trackingHistory', t.id, `Total ${totalDist} km`);
    });

    res.json({ ok: true, trip: getDb().trackingHistory[tripId] });
  });

  app.post('/api/employee/presence', requireAuth, async (req: AuthedRequest, res) => {
    const session = req.session!;
    const empId = session.employeeId;
    if (!empId) {
      res.json({ ok: true });
      return;
    }
    const isOnline = Boolean(req.body?.isOnline);
    await saveDb((d) => {
      if (d.locations[empId]) {
        d.locations[empId].isOnline = isOnline;
        d.locations[empId].updatedAt = new Date().toISOString();
      }
    });
    res.json({ ok: true });
  });

  app.post('/api/leave-requests', requireAuth, async (req: AuthedRequest, res) => {
    const session = req.session!;
    const db = getDb();
    const targetEmpId =
      session.role === 'admin' && req.body?.employeeId ? String(req.body.employeeId) : session.employeeId;
    const emp = targetEmpId ? db.employees[targetEmpId] : undefined;
    if (!emp) {
      res.status(404).json({ error: 'Pegawai tidak ditemukan.' });
      return;
    }

    const { type, startDate, endDate, reason, attachmentName, attachmentType, attachmentData } =
      req.body as {
        type: 'izin_pribadi' | 'sakit' | 'cuti' | 'tidak_masuk' | 'keperluan_mendesak';
        startDate: string;
        endDate: string;
        reason: string;
        attachmentName?: string;
        attachmentType?: string;
        attachmentData?: string;
      };

    if (!type || !startDate || !endDate || String(reason || '').trim().length < 3) {
      res.status(400).json({ error: 'Lengkapi jenis izin, tanggal, dan alasan minimal 3 karakter.' });
      return;
    }

    const now = new Date();
    const reqId = `leave-${emp.id}-${Date.now()}`;
    await saveDb((d) => {
      d.leaveRequests[reqId] = {
        id: reqId,
        employeeId: emp.id,
        employeeName: emp.fullName,
        uid: emp.linkedUid || session.sub,
        type,
        startDate,
        endDate,
        reason: reason.trim(),
        attachmentName: attachmentName || '',
        attachmentType: attachmentType || '',
        attachmentData: attachmentData || '',
        status: 'pending',
        adminNote: '',
        reviewedBy: '',
        reviewedAt: '',
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };

      pushNotification(d, {
        targetRole: 'admin',
        targetEmployeeId: emp.id,
        uid: emp.linkedUid || session.sub,
        category: 'leave',
        title: `Pengajuan ${type.replace('_', ' ')}`,
        message: `${emp.fullName} mengajukan ${type.replace('_', ' ')} (${startDate} s/d ${endDate}).`,
      });

      pushAudit(d, session.sub, emp.username, session.role, 'Ajukan Izin/Sakit', 'leaveRequests', reqId, `${type}: ${startDate}`);
    });

    res.json({ ok: true, id: reqId });
  });

  app.post('/api/notifications/admin-alert', requireAuth, async (req: AuthedRequest, res) => {
    const session = req.session!;
    const db = getDb();
    const emp = session.employeeId ? db.employees[session.employeeId] : undefined;
    const { category, title, message } = req.body as {
      category?: 'check_in' | 'check_out' | 'late' | 'leave' | 'tracking' | 'gps_alert' | 'system';
      title?: string;
      message?: string;
    };

    if (!title || !message) {
      res.status(400).json({ error: 'Judul dan pesan notifikasi wajib diisi.' });
      return;
    }

    await saveDb((d) => {
      pushNotification(d, {
        targetRole: 'admin',
        targetEmployeeId: emp?.id,
        uid: session.sub,
        category: category || 'system',
        title,
        message,
      });
    });

    res.json({ ok: true });
  });

  // --- ADMIN / DIREKTUR MANAGEMENT ENDPOINTS ---
  app.post('/api/employees', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const fullName = String(req.body?.fullName || '').trim();
    const username = String(req.body?.username || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '');
    const phone = String(req.body?.phone || '').trim();
    const position = String(req.body?.position || '').trim();
    const status = req.body?.status === 'inactive' ? 'inactive' : 'active';
    const initialPass = String(req.body?.password || '').trim() || 'Rey@2026';

    if (fullName.length < 2 || username.length < 2 || phone.length < 6) {
      res.status(400).json({ error: 'Lengkapi nama lengkap, username valid, dan nomor HP.' });
      return;
    }

    const db = getDb();
    if (db.admins[username] || db.credentials[username]) {
      res.status(409).json({ error: `Username "${username}" sudah digunakan.` });
      return;
    }

    const nextNum = Object.keys(db.employees).length + 1;
    const empId = `EMP-${String(nextNum).padStart(3, '0')}-${Date.now().toString().slice(-3)}`;
    const empCode = `RRC-${String(nextNum).padStart(3, '0')}`;
    const uid = `USR-${empId}`;
    const nowIso = new Date().toISOString();
    const { hash, salt } = hashPassword(initialPass);

    await saveDb((d) => {
      d.employees[empId] = {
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
      d.credentials[username] = {
        username,
        employeeId: empId,
        passwordHash: hash,
        passwordSalt: salt,
        linkedUid: uid,
        mustChangePassword: true,
        updatedAt: nowIso,
      };
      d.users[uid] = {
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
      pushAudit(d, req.session!.sub, req.session!.username, 'admin', 'Tambah Pegawai Baru', 'employees', empId, `${fullName} (@${username})`);
    });

    res.json({ ok: true, employee: getDb().employees[empId] });
  });

  app.put('/api/employees/:id', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const empId = String(req.params.id);
    const db = getDb();
    const existing = db.employees[empId];
    if (!existing) {
      res.status(404).json({ error: 'Pegawai tidak ditemukan.' });
      return;
    }

    const fullName = String(req.body?.fullName || '').trim();
    const phone = String(req.body?.phone || '').trim();
    const position = String(req.body?.position || '').trim();
    const status = req.body?.status === 'inactive' ? 'inactive' : 'active';
    const newPassword = String(req.body?.password || '').trim();

    if (fullName.length < 2 || phone.length < 6) {
      res.status(400).json({ error: 'Nama lengkap dan nomor HP wajib diisi.' });
      return;
    }

    const nowIso = new Date().toISOString();
    await saveDb((d) => {
      const emp = d.employees[empId];
      emp.fullName = fullName;
      emp.phone = phone;
      emp.position = position || emp.position;
      emp.status = status;
      emp.updatedAt = nowIso;

      if (emp.linkedUid && d.users[emp.linkedUid]) {
        d.users[emp.linkedUid].displayName = fullName;
        d.users[emp.linkedUid].updatedAt = nowIso;
      }

      if (newPassword.length >= 6) {
        const { hash, salt } = hashPassword(newPassword);
        d.credentials[emp.username] = {
          username: emp.username,
          employeeId: emp.id,
          passwordHash: hash,
          passwordSalt: salt,
          linkedUid: emp.linkedUid || '',
          mustChangePassword: true,
          updatedAt: nowIso,
        };
      }

      pushAudit(d, req.session!.sub, req.session!.username, 'admin', 'Edit Data Pegawai', 'employees', empId, `Perbarui ${fullName} (${status})`);
    });

    res.json({ ok: true, employee: getDb().employees[empId] });
  });

  app.post('/api/employees/:id/reset-password', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const empId = String(req.params.id);
    const db = getDb();
    const emp = db.employees[empId];
    if (!emp) {
      res.status(404).json({ error: 'Pegawai tidak ditemukan.' });
      return;
    }

    const targetPassword = String(req.body?.password || 'Rey@2026');
    const { hash, salt } = hashPassword(targetPassword);
    const nowIso = new Date().toISOString();

    await saveDb((d) => {
      d.credentials[emp.username] = {
        username: emp.username,
        employeeId: emp.id,
        passwordHash: hash,
        passwordSalt: salt,
        linkedUid: emp.linkedUid || '',
        mustChangePassword: true,
        updatedAt: nowIso,
      };
      pushAudit(d, req.session!.sub, req.session!.username, 'admin', 'Reset Kata Sandi Pegawai', 'credentials', emp.username, `Reset sandi ${emp.fullName} ke sandi standar`);
    });

    res.json({ ok: true });
  });

  app.delete('/api/employees/:id', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const empId = String(req.params.id);
    const db = getDb();
    const emp = db.employees[empId];
    if (!emp) {
      res.status(404).json({ error: 'Pegawai tidak ditemukan.' });
      return;
    }

    await saveDb((d) => {
      delete d.employees[empId];
      delete d.credentials[emp.username];
      if (emp.linkedUid) delete d.users[emp.linkedUid];
      delete d.locations[empId];
      pushAudit(d, req.session!.sub, req.session!.username, 'admin', 'Hapus Pegawai', 'employees', empId, `Menghapus ${emp.fullName}`);
    });

    res.json({ ok: true });
  });

  app.post('/api/leave-requests/:id/review', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const reqId = String(req.params.id);
    const decision = req.body?.decision === 'approved' ? 'approved' : 'rejected';
    const adminNote = String(req.body?.adminNote || '').trim();
    const db = getDb();
    const leave = db.leaveRequests[reqId];
    if (!leave) {
      res.status(404).json({ error: 'Pengajuan izin tidak ditemukan.' });
      return;
    }

    const now = new Date();
    const reviewedAt = formatWibParts(now).wibDisplay;

    await saveDb((d) => {
      const target = d.leaveRequests[reqId];
      target.status = decision;
      target.adminNote = adminNote;
      target.reviewedBy = d.admins[req.session!.username]?.name || 'Direktur REY RENT CARS';
      target.reviewedAt = reviewedAt;
      target.updatedAt = now.toISOString();

      pushNotification(d, {
        targetRole: 'employee',
        targetEmployeeId: target.employeeId,
        uid: target.uid,
        category: 'leave',
        title: decision === 'approved' ? 'Pengajuan Disetujui' : 'Pengajuan Ditolak',
        message: `Pengajuan ${target.type.replace('_', ' ')} (${target.startDate}) ${
          decision === 'approved' ? 'DISETUJUI' : 'DITOLAK'
        }${adminNote ? `. Catatan: ${adminNote}` : ''}`,
      });

      pushAudit(
        d,
        req.session!.sub,
        req.session!.username,
        'admin',
        decision === 'approved' ? 'Setujui Izin/Sakit' : 'Tolak Izin/Sakit',
        'leaveRequests',
        reqId,
        `${target.employeeName} (${decision})`
      );
    });

    res.json({ ok: true });
  });

  app.post('/api/attendance/:id/approve-overtime', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const attId = String(req.params.id);
    const db = getDb();
    const att = db.attendance[attId];
    if (!att) {
      res.status(404).json({ error: 'Catatan absensi tidak ditemukan.' });
      return;
    }
    await saveDb((d) => {
      const target = d.attendance[attId];
      target.overtimeApproved = true;
      if ((target.overtimeMinutes || 0) > 0) target.status = 'lembur';
      target.updatedAt = new Date().toISOString();
      pushAudit(d, req.session!.sub, req.session!.username, 'admin', 'Setujui Lembur', 'attendance', attId, `${target.employeeName} (${target.dateWib})`);
    });
    res.json({ ok: true });
  });

  app.post('/api/attendance/:id/allow-reclockin', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const attId = String(req.params.id);
    const db = getDb();
    const att = db.attendance[attId];
    if (!att) {
      res.status(404).json({ error: 'Catatan absensi tidak ditemukan.' });
      return;
    }
    await saveDb((d) => {
      const target = d.attendance[attId];
      target.reClockInApproved = true;
      target.updatedAt = new Date().toISOString();
      pushAudit(d, req.session!.sub, req.session!.username, 'admin', 'Izinkan Absen Ulang', 'attendance', attId, `${target.employeeName} (${target.dateWib})`);
    });
    res.json({ ok: true });
  });

  app.put('/api/schedule', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const body = req.body as Partial<WorkSchedule>;
    const nowIso = new Date().toISOString();
    await saveDb((d) => {
      d.workSchedules.default = {
        ...d.workSchedules.default,
        ...body,
        id: 'default',
        timezone: 'Asia/Jakarta',
        updatedAt: nowIso,
      };
      pushAudit(
        d,
        req.session!.sub,
        req.session!.username,
        'admin',
        'Ubah Jam Kerja',
        'workSchedules',
        'default',
        `${d.workSchedules.default.startTime} - ${d.workSchedules.default.endTime}`
      );
    });
    res.json({ ok: true, schedule: getDb().workSchedules.default });
  });

  app.put('/api/settings', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const body = req.body as Partial<StoreDatabase['adminSettings']['default']>;
    const nowIso = new Date().toISOString();
    await saveDb((d) => {
      d.adminSettings.default = {
        ...d.adminSettings.default,
        ...body,
        id: 'default',
        timezone: 'Asia/Jakarta',
        updatedAt: nowIso,
      };
      pushAudit(d, req.session!.sub, req.session!.username, 'admin', 'Ubah Pengaturan Sistem', 'adminSettings', 'default', 'Pembaruan kebijakan & sistem');
    });
    res.json({ ok: true, settings: getDb().adminSettings.default });
  });

  app.post('/api/reports/monthly', requireAuth, requireAdmin, async (req: AuthedRequest, res) => {
    const { monthKey, totalEmployees, attendanceRate, totalHours, summaryText } = req.body as {
      monthKey: string;
      totalEmployees: number;
      attendanceRate: number;
      totalHours: number;
      summaryText: string;
    };
    const repId = `rep-${monthKey}`;
    const nowIso = new Date().toISOString();
    await saveDb((d) => {
      d.monthlyReports[repId] = {
        id: repId,
        monthKey,
        generatedBy: d.admins[req.session!.username]?.name || 'Direktur REY RENT CARS',
        totalEmployees,
        attendanceRate,
        totalHours,
        summaryText,
        createdAt: nowIso,
      };
      pushAudit(d, req.session!.sub, req.session!.username, 'admin', 'Simpan Laporan Bulanan', 'monthlyReports', repId, `Bulan ${monthKey}`);
    });
    res.json({ ok: true });
  });

  app.post('/api/notifications/:id/read', requireAuth, async (req: AuthedRequest, res) => {
    const id = String(req.params.id);
    await saveDb((d) => {
      if (d.notifications[id]) {
        d.notifications[id].isRead = true;
      }
    });
    res.json({ ok: true });
  });

  app.post('/api/notifications/read-all', requireAuth, requireAdmin, async (_req, res) => {
    await saveDb((d) => {
      for (const n of Object.values(d.notifications)) {
        if (n.targetRole === 'admin') {
          n.isRead = true;
        }
      }
    });
    res.json({ ok: true });
  });

  app.get('/api/backup', requireAuth, requireAdmin, (req: AuthedRequest, res) => {
    const db = getDb();
    saveDb((d) => {
      pushAudit(d, req.session!.sub, req.session!.username, 'admin', 'Backup Data Sistem', 'adminSettings', 'backup', 'Ekspor JSON lengkap');
    }).catch(() => {});

    res.json({
      exportedAtWib: formatWibParts(new Date()).wibDisplay,
      company: 'REY RENT CARS',
      employees: Object.values(db.employees),
      attendance: Object.values(db.attendance),
      trackingHistory: Object.values(db.trackingHistory),
      leaveRequests: Object.values(db.leaveRequests),
      workSchedule: db.workSchedules.default,
      settings: db.adminSettings.default,
    });
  });

  // Google Maps Geocoding REST API v4 Reverse Geocoding Proxy (avoids browser CORS trap)
  app.get('/api/geocode/reverse', async (req, res) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      res.status(400).json({ error: 'Koordinat lat/lng tidak valid.' });
      return;
    }

    const apiKey = process.env.VITE_GOOGLE_MAPS_API_KEY || process.env.GOOGLE_MAPS_API_KEY || '';
    if (!apiKey) {
      res.json({
        address: `Koordinat ${lat.toFixed(6)}, ${lng.toFixed(6)}`,
        source: 'coordinates_fallback',
      });
      return;
    }

    try {
      const url = new URL('https://geocode.googleapis.com/v4/geocode/location');
      url.searchParams.append('location.latitude', String(lat));
      url.searchParams.append('location.longitude', String(lng));
      url.searchParams.append('languageCode', 'id');
      url.searchParams.append('regionCode', 'ID');

      const response = await fetch(url.toString(), {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'results.placeId,results.formattedAddress',
          'X-Goog-Maps-Solution-ID': 'gmp_mcp_codeassist_v1_aistudio',
        },
      });

      const payload = (await response.json().catch(() => ({}))) as {
        results?: Array<{ formattedAddress?: string; placeId?: string }>;
        error?: { status?: string; message?: string };
      };

      if (response.status === 429 || payload?.error?.status === 'RESOURCE_EXHAUSTED') {
        res.status(429).json({
          quotaExceeded: true,
          error: payload?.error?.message || 'Google Maps Platform quota exceeded',
          address: `Koordinat ${lat.toFixed(6)}, ${lng.toFixed(6)}`,
        });
        return;
      }

      if (!response.ok) {
        res.json({
          address: `Koordinat ${lat.toFixed(6)}, ${lng.toFixed(6)}`,
          source: 'fallback',
        });
        return;
      }

      const first = payload?.results?.[0];
      res.json({
        address: first?.formattedAddress || `Koordinat ${lat.toFixed(6)}, ${lng.toFixed(6)}`,
        placeId: first?.placeId || null,
        source: 'google_geocoding_v4',
      });
    } catch {
      res.json({
        address: `Koordinat ${lat.toFixed(6)}, ${lng.toFixed(6)}`,
        source: 'network_fallback',
      });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Endpoint API tidak ditemukan.' });
  });

  const httpServer = http.createServer(app);
  const isProduction = process.env.NODE_ENV === 'production' && fs.existsSync(path.join(__dirname, 'dist', 'index.html'));

  if (!isProduction) {
    // In dev mode (ais-dev-*), any browser/Android phone with a leftover VitePWA service worker
    // would otherwise receive text/html for /sw.js and stay stuck on stale localStorage code forever.
    const selfDestructSw = `
self.addEventListener('install', () => {
  self.skipWaiting();
});
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
      await self.registration.unregister();
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) {
        client.navigate(client.url);
      }
    } catch (_) {}
  })());
});
`.trim();

    app.get(['/sw.js', '/dev-sw.js', '/registerSW.js'], (req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Service-Worker-Allowed', '/');
      if (req.path === '/registerSW.js') {
        res.send('');
        return;
      }
      res.send(selfDestructSw);
    });

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        watch: null,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.get('/sw.js', (_req, res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.sendFile(path.join(distDir, 'sw.js'));
    });
    app.use(express.static(distDir, { index: false }));
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`REY RENT CARS Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
