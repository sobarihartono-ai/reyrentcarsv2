import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  AdminSettings,
  AppNotification,
  AttendanceRecord,
  AuditLog,
  Employee,
  EmployeeCredential,
  FaceVerificationLog,
  LeaveRequest,
  MonthlyReport,
  TrackingTrip,
  UserProfile,
  WorkSchedule,
} from '../src/types/app';

export interface AdminAccount {
  uid: string;
  username: string;
  name: string;
  role: 'admin';
  passwordHash: string;
  passwordSalt: string;
  updatedAt: string;
}

export interface StoreDatabase {
  admins: Record<string, AdminAccount>;
  users: Record<string, UserProfile>;
  employees: Record<string, Employee>;
  credentials: Record<string, EmployeeCredential>;
  attendance: Record<string, AttendanceRecord>;
  faceVerification: Record<string, FaceVerificationLog>;
  locations: Record<string, import('../src/types/app').EmployeeLocation>;
  trackingHistory: Record<string, TrackingTrip>;
  leaveRequests: Record<string, LeaveRequest>;
  workSchedules: Record<string, WorkSchedule>;
  notifications: Record<string, AppNotification>;
  monthlyReports: Record<string, MonthlyReport>;
  adminSettings: Record<string, AdminSettings>;
  auditLogs: Record<string, AuditLog>;
}

export interface SessionPayload {
  sub: string;
  role: 'admin' | 'employee';
  username: string;
  employeeId?: string;
  exp: number;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_PATH = path.join(DATA_DIR, 'rey-rent-car-db.json');
const SECRET_PATH = path.join(DATA_DIR, 'session.secret');

export const DEFAULT_PRIVACY_POLICY =
  'Kebijakan Privasi REY RENT CARS: Titik koordinat GPS dan jalur pelacakan otomatis dicatat semata-mata untuk keperluan verifikasi kehadiran dan pemantauan operasional selama jam kerja berlangsung atas persetujuan pegawai. Data lokasi dan dokumen pengajuan izin/sakit disimpan aman dan tidak pernah dipublikasikan ke pihak eksternal. Pegawai berhak mengajukan peninjauan atau penghapusan data pribadi kepada Direktur/Admin setelah masa kerja berakhir sesuai masa retensi perusahaan.';

export const INITIAL_EMPLOYEES = [
  { id: 'EMP-001', employeeCode: 'RRC-001', fullName: 'Muhammad Fahmi', username: 'fahmi', phone: '0812-8801-0001', position: 'Koordinator Armada' },
  { id: 'EMP-002', employeeCode: 'RRC-002', fullName: 'Rian Gunawan', username: 'rian', phone: '0812-8801-0002', position: 'Driver Eksekutif' },
  { id: 'EMP-003', employeeCode: 'RRC-003', fullName: 'Hendra Setiawan Fahrazi', username: 'hendra', phone: '0812-8801-0003', position: 'Driver VIP' },
  { id: 'EMP-004', employeeCode: 'RRC-004', fullName: 'Hairil', username: 'hairil', phone: '0812-8801-0004', position: 'Driver Operasional' },
  { id: 'EMP-005', employeeCode: 'RRC-005', fullName: 'Ara Suhara', username: 'ara', phone: '0812-8801-0005', position: 'Staff Administrasi Armada' },
  { id: 'EMP-006', employeeCode: 'RRC-006', fullName: 'Didin Wahyudin', username: 'didin', phone: '0812-8801-0006', position: 'Driver Operasional' },
  { id: 'EMP-007', employeeCode: 'RRC-007', fullName: 'Hendi Mahmudah', username: 'hendi', phone: '0812-8801-0007', position: 'Teknisi & Perawatan Unit' },
  { id: 'EMP-008', employeeCode: 'RRC-008', fullName: 'Wily Fakhrul Fauji', username: 'wily', phone: '0812-8801-0008', position: 'Driver Bandara & Antar Kota' },
  { id: 'EMP-009', employeeCode: 'RRC-009', fullName: 'Miftah Fauzi', username: 'miftah', phone: '0812-8801-0009', position: 'Staff Logistik & Pengiriman' },
];

export function hashPassword(password: string, existingSalt?: string): { hash: string; salt: string } {
  const salt = existingSalt || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash: derived, salt };
}

export function verifyPassword(password: string, salt: string, storedHash: string): boolean {
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const storedBuf = Buffer.from(storedHash, 'hex');
    if (derived.length !== storedBuf.length) return false;
    return crypto.timingSafeEqual(derived, storedBuf);
  } catch {
    return false;
  }
}

function getSessionSecret(): string {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
    return process.env.SESSION_SECRET;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(SECRET_PATH)) {
    const existing = fs.readFileSync(SECRET_PATH, 'utf8').trim();
    if (existing.length >= 32) return existing;
  }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(SECRET_PATH, generated, { encoding: 'utf8', mode: 0o600 });
  return generated;
}

const SESSION_SECRET = getSessionSecret();

export function createSessionToken(payload: Omit<SessionPayload, 'exp'>, ttlDays = 7): string {
  const fullPayload: SessionPayload = {
    ...payload,
    exp: Date.now() + ttlDays * 24 * 60 * 60 * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string): SessionPayload | null {
  try {
    const [encoded, sig] = token.split('.');
    if (!encoded || !sig) return null;
    const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    if (!parsed?.sub || !parsed?.role || !parsed?.exp || parsed.exp < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

let dbCache: StoreDatabase | null = null;
let writeQueue: Promise<void> = Promise.resolve();

function buildInitialDb(): StoreDatabase {
  const nowIso = new Date().toISOString();
  const adminCred = hashPassword('Dikunci123');

  const db: StoreDatabase = {
    admins: {
      usman: {
        uid: 'ADMIN-USMAN',
        username: 'usman',
        name: 'Usman — Direktur REY RENT CARS',
        role: 'admin',
        passwordHash: adminCred.hash,
        passwordSalt: adminCred.salt,
        updatedAt: nowIso,
      },
    },
    users: {},
    employees: {},
    credentials: {},
    attendance: {},
    faceVerification: {},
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
    const cred = hashPassword('Rey@2026');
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
      passwordHash: cred.hash,
      passwordSalt: cred.salt,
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

function ensureRequiredAccounts(db: StoreDatabase): boolean {
  let dirty = false;
  const nowIso = new Date().toISOString();

  if (!db.admins?.usman) {
    const adminCred = hashPassword('Dikunci123');
    db.admins = db.admins || {};
    db.admins.usman = {
      uid: 'ADMIN-USMAN',
      username: 'usman',
      name: 'Usman — Direktur REY RENT CARS',
      role: 'admin',
      passwordHash: adminCred.hash,
      passwordSalt: adminCred.salt,
      updatedAt: nowIso,
    };
    dirty = true;
  } else if (db.admins.usman.name === 'Usman — Direktur REY RENT CAR') {
    db.admins.usman.name = 'Usman — Direktur REY RENT CARS';
    db.admins.usman.updatedAt = nowIso;
    dirty = true;
  }

  if (!db.workSchedules?.default) {
    db.workSchedules = db.workSchedules || {};
    db.workSchedules.default = buildInitialDb().workSchedules.default;
    dirty = true;
  }

  if (!db.adminSettings?.default) {
    db.adminSettings = db.adminSettings || {};
    db.adminSettings.default = buildInitialDb().adminSettings.default;
    dirty = true;
  } else {
    if (db.adminSettings.default.companyName === 'REY RENT CAR') {
      db.adminSettings.default.companyName = 'REY RENT CARS';
      db.adminSettings.default.updatedAt = nowIso;
      dirty = true;
    }
    if (
      db.adminSettings.default.privacyPolicyText?.startsWith('Kebijakan Privasi REY RENT CAR:') ||
      db.adminSettings.default.privacyPolicyText?.includes('Data biometrik wajah')
    ) {
      db.adminSettings.default.privacyPolicyText = DEFAULT_PRIVACY_POLICY;
      db.adminSettings.default.updatedAt = nowIso;
      dirty = true;
    }
  }

  for (const emp of INITIAL_EMPLOYEES) {
    if (!db.employees[emp.id] && !Object.values(db.employees).some((e) => e.username === emp.username)) {
      const uid = `USR-${emp.id}`;
      const cred = hashPassword('Rey@2026');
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
        passwordHash: cred.hash,
        passwordSalt: cred.salt,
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
      dirty = true;
    }
  }

  return dirty;
}

export function getDb(): StoreDatabase {
  if (dbCache) return dbCache;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(DB_PATH)) {
    try {
      const raw = fs.readFileSync(DB_PATH, 'utf8');
      const parsed = JSON.parse(raw) as StoreDatabase;
      const dirty = ensureRequiredAccounts(parsed);
      dbCache = parsed;
      if (dirty) persistDbSync(dbCache);
      return dbCache;
    } catch {
      dbCache = buildInitialDb();
      persistDbSync(dbCache);
      return dbCache;
    }
  }
  dbCache = buildInitialDb();
  persistDbSync(dbCache);
  return dbCache;
}

function persistDbSync(db: StoreDatabase): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmpPath = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmpPath, DB_PATH);
}

export async function saveDb(mutator: (db: StoreDatabase) => void): Promise<StoreDatabase> {
  const db = getDb();
  mutator(db);
  writeQueue = writeQueue.then(async () => {
    persistDbSync(db);
  });
  await writeQueue;
  return db;
}
