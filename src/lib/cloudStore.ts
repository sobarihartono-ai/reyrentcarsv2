import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import type {
  AdminSettings,
  AppNotification,
  AttendanceRecord,
  AuditLog,
  Employee,
  EmployeeCredential,
  EmployeeLocation,
  LeaveRequest,
  MonthlyReport,
  TrackingPoint,
  TrackingTrip,
  UserProfile,
  WorkSchedule,
} from '../types/app';
import type { AdminBootstrapData, EmployeeBootstrapData, SessionResponse } from './apiClient';
import { db, handleFirestoreError, OperationType } from './firebase';
import { DEFAULT_PRIVACY_POLICY, INITIAL_EMPLOYEES } from './seedData';
import {
  evaluateCheckIn,
  evaluateCheckOut,
  formatMinutesToDuration,
  formatWibDate,
  formatWibFull,
  formatWibTime,
  getServerNow,
  haversineDistanceKm,
} from './timeWib';

const CLOUD_SESSION_KEY = 'rey_rent_cars_cloud_session_v2';
const LEGACY_TOKEN_KEY = 'rey_rent_car_session_token_v1';
const LEGACY_DB_KEY = 'rey_rent_cars_fallback_db_v1';

interface CloudAdminDoc {
  uid: string;
  username: string;
  email: string;
  name: string;
  role: 'director' | 'admin';
  passwordHash: string;
  passwordSalt: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface CloudSessionPayload {
  sub: string;
  role: 'admin' | 'employee';
  username: string;
  employeeId?: string;
  exp: number;
}

export class CloudStoreError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function getStoredCloudSessionToken(): string {
  try {
    localStorage.removeItem(LEGACY_TOKEN_KEY);
    localStorage.removeItem(LEGACY_DB_KEY);
    return localStorage.getItem(CLOUD_SESSION_KEY) || '';
  } catch {
    return '';
  }
}

export function setStoredCloudSessionToken(token: string | null): void {
  try {
    localStorage.removeItem(LEGACY_TOKEN_KEY);
    localStorage.removeItem(LEGACY_DB_KEY);
    if (token) {
      localStorage.setItem(CLOUD_SESSION_KEY, token);
    } else {
      localStorage.removeItem(CLOUD_SESSION_KEY);
    }
  } catch {
    // Ignore storage error
  }
}

function encodeSessionToken(payload: Omit<CloudSessionPayload, 'exp'>): string {
  const full: CloudSessionPayload = {
    ...payload,
    exp: Date.now() + 14 * 24 * 60 * 60 * 1000,
  };
  return `cloud.${btoa(unescape(encodeURIComponent(JSON.stringify(full))))}`;
}

export function decodeCloudSessionToken(token: string): CloudSessionPayload | null {
  if (!token || !token.startsWith('cloud.')) return null;
  try {
    const json = decodeURIComponent(escape(atob(token.slice(6))));
    const parsed = JSON.parse(json) as CloudSessionPayload;
    if (!parsed?.sub || !parsed?.role || !parsed?.exp || parsed.exp < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

function randomHex(bytesLen: number): string {
  const arr = new Uint8Array(bytesLen);
  globalThis.crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hashPasswordWeb(password: string, existingSalt?: string): Promise<{ hash: string; salt: string }> {
  const salt = existingSalt || randomHex(16);
  if (globalThis.crypto?.subtle) {
    const enc = new TextEncoder();
    const keyMaterial = await globalThis.crypto.subtle.importKey(
      'raw',
      enc.encode(password),
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );
    const derived = await globalThis.crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: enc.encode(salt),
        iterations: 50000,
        hash: 'SHA-256',
      },
      keyMaterial,
      256
    );
    const bytes = new Uint8Array(derived);
    const hash = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return { hash, salt };
  }
  // Fallback deterministic mixing if SubtleCrypto is unavailable on non-secure localhost IP
  const raw = `${salt}:${password}:reyrentcars`;
  let acc = '';
  for (let round = 0; round < 8; round++) {
    let h = 0x811c9dc5 ^ round;
    for (let i = 0; i < raw.length; i++) {
      h ^= raw.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    acc += (h >>> 0).toString(16).padStart(8, '0');
  }
  return { hash: acc, salt };
}

function salsa20_8(B: Uint32Array): void {
  const x = new Uint32Array(B);
  const rotl = (v: number, n: number) => ((v << n) | (v >>> (32 - n))) >>> 0;
  for (let i = 0; i < 4; i++) {
    x[4] ^= rotl((x[0] + x[12]) >>> 0, 7);
    x[8] ^= rotl((x[4] + x[0]) >>> 0, 9);
    x[12] ^= rotl((x[8] + x[4]) >>> 0, 13);
    x[0] ^= rotl((x[12] + x[8]) >>> 0, 18);

    x[9] ^= rotl((x[5] + x[1]) >>> 0, 7);
    x[13] ^= rotl((x[9] + x[5]) >>> 0, 9);
    x[1] ^= rotl((x[13] + x[9]) >>> 0, 13);
    x[5] ^= rotl((x[1] + x[13]) >>> 0, 18);

    x[14] ^= rotl((x[10] + x[6]) >>> 0, 7);
    x[2] ^= rotl((x[14] + x[10]) >>> 0, 9);
    x[6] ^= rotl((x[2] + x[14]) >>> 0, 13);
    x[10] ^= rotl((x[6] + x[2]) >>> 0, 18);

    x[3] ^= rotl((x[15] + x[11]) >>> 0, 7);
    x[7] ^= rotl((x[3] + x[15]) >>> 0, 9);
    x[11] ^= rotl((x[7] + x[3]) >>> 0, 13);
    x[15] ^= rotl((x[11] + x[7]) >>> 0, 18);

    x[1] ^= rotl((x[0] + x[3]) >>> 0, 7);
    x[2] ^= rotl((x[1] + x[0]) >>> 0, 9);
    x[3] ^= rotl((x[2] + x[1]) >>> 0, 13);
    x[0] ^= rotl((x[3] + x[2]) >>> 0, 18);

    x[6] ^= rotl((x[5] + x[4]) >>> 0, 7);
    x[7] ^= rotl((x[6] + x[5]) >>> 0, 9);
    x[4] ^= rotl((x[7] + x[6]) >>> 0, 13);
    x[5] ^= rotl((x[4] + x[7]) >>> 0, 18);

    x[11] ^= rotl((x[10] + x[9]) >>> 0, 7);
    x[8] ^= rotl((x[11] + x[10]) >>> 0, 9);
    x[9] ^= rotl((x[8] + x[11]) >>> 0, 13);
    x[10] ^= rotl((x[9] + x[8]) >>> 0, 18);

    x[12] ^= rotl((x[15] + x[14]) >>> 0, 7);
    x[13] ^= rotl((x[12] + x[15]) >>> 0, 9);
    x[14] ^= rotl((x[13] + x[12]) >>> 0, 13);
    x[15] ^= rotl((x[14] + x[13]) >>> 0, 18);
  }
  for (let i = 0; i < 16; i++) {
    B[i] = (B[i] + x[i]) >>> 0;
  }
}

function scryptBlockMix(B: Uint32Array, out: Uint32Array, r: number): void {
  const X = new Uint32Array(16);
  const T = new Uint32Array(16);
  X.set(B.subarray((2 * r - 1) * 16, 2 * r * 16));
  for (let i = 0; i < 2 * r; i++) {
    const bOff = i * 16;
    for (let k = 0; k < 16; k++) {
      T[k] = X[k] ^ B[bOff + k];
    }
    salsa20_8(T);
    X.set(T);
    const destIdx = (i & 1) === 0 ? (i >> 1) * 16 : (r + (i >> 1)) * 16;
    out.set(X, destIdx);
  }
}

async function deriveLegacyScryptHex(password: string, salt: string): Promise<string> {
  if (!globalThis.crypto?.subtle) return '';
  const enc = new TextEncoder();
  const N = 16384;
  const r = 8;
  const wordsPerChunk = 32 * r; // 256 uint32 = 1024 bytes
  const keyMaterial = await globalThis.crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bBuf = await globalThis.crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: enc.encode(salt),
      iterations: 1,
      hash: 'SHA-256',
    },
    keyMaterial,
    wordsPerChunk * 32
  );
  const bBytes = new Uint8Array(bBuf);
  const X = new Uint32Array(wordsPerChunk);
  for (let i = 0; i < wordsPerChunk; i++) {
    const off = i * 4;
    X[i] = (bBytes[off] | (bBytes[off + 1] << 8) | (bBytes[off + 2] << 16) | (bBytes[off + 3] << 24)) >>> 0;
  }

  const V = new Uint32Array(N * wordsPerChunk);
  const Y = new Uint32Array(wordsPerChunk);
  for (let i = 0; i < N; i++) {
    V.set(X, i * wordsPerChunk);
    scryptBlockMix(X, Y, r);
    X.set(Y);
  }
  const intIdx = (2 * r - 1) * 16;
  for (let i = 0; i < N; i++) {
    const j = X[intIdx] & (N - 1);
    const off = j * wordsPerChunk;
    for (let k = 0; k < wordsPerChunk; k++) {
      X[k] ^= V[off + k];
    }
    scryptBlockMix(X, Y, r);
    X.set(Y);
  }

  const mixedBytes = new Uint8Array(wordsPerChunk * 4);
  for (let i = 0; i < wordsPerChunk; i++) {
    const w = X[i];
    const off = i * 4;
    mixedBytes[off] = w & 0xff;
    mixedBytes[off + 1] = (w >>> 8) & 0xff;
    mixedBytes[off + 2] = (w >>> 16) & 0xff;
    mixedBytes[off + 3] = (w >>> 24) & 0xff;
  }

  const finalBits = await globalThis.crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: mixedBytes,
      iterations: 1,
      hash: 'SHA-256',
    },
    keyMaterial,
    512
  );
  return Array.from(new Uint8Array(finalBits), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifyPasswordWeb(password: string, salt: string, expectedHash: string): Promise<boolean> {
  const hash =
    expectedHash.length === 128
      ? await deriveLegacyScryptHex(password, salt)
      : (await hashPasswordWeb(password, salt)).hash;
  if (hash.length !== expectedHash.length) return false;
  let diff = 0;
  for (let i = 0; i < hash.length; i++) {
    diff |= hash.charCodeAt(i) ^ expectedHash.charCodeAt(i);
  }
  return diff === 0;
}

function normalizeValue(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === 'object') {
    const maybeTs = val as { toDate?: () => Date };
    if (typeof maybeTs.toDate === 'function') {
      return maybeTs.toDate().toISOString();
    }
    if (Array.isArray(val)) {
      return val.map(normalizeValue);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = normalizeValue(v);
      }
    }
    return out;
  }
  return val;
}

function normalizeDoc<T>(data: unknown): T {
  return normalizeValue(data) as T;
}

function omitUndefined<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function getDefaultSchedule(): WorkSchedule {
  return {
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
  };
}

function getDefaultSettings(): AdminSettings {
  return {
    id: 'default',
    companyName: 'REY RENT CARS',
    tagline: 'SMART ATTENDANCE – REALTIME EMPLOYEE MONITORING',
    timezone: 'Asia/Jakarta',
    privacyPolicyText: DEFAULT_PRIVACY_POLICY,
    dataRetentionDays: 365,
    allowMockLocation: false,
    requireConsent: true,
  };
}

function sanitizeId(raw: string, fallbackPrefix = 'id'): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '-');
  return cleaned.length >= 1 ? cleaned.slice(0, 120) : `${fallbackPrefix}-${Date.now()}`;
}

let seedPromise: Promise<void> | null = null;

export async function ensureCloudSeedIfNeeded(): Promise<void> {
  if (seedPromise) return seedPromise;
  seedPromise = (async () => {
    const adminRef = doc(db, 'admins', 'usman');
    const schedRef = doc(db, 'workSchedules', 'default');
    const setRef = doc(db, 'adminSettings', 'default');

    let adminSnap;
    let schedSnap;
    let setSnap;
    try {
      [adminSnap, schedSnap, setSnap] = await Promise.all([
        getDoc(adminRef),
        getDoc(schedRef),
        getDoc(setRef),
      ]);
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, 'admins/usman');
    }

    if (!adminSnap.exists()) {
      const adminCred = await hashPasswordWeb('Dikunci123');
      try {
        await setDoc(adminRef, {
          uid: 'ADMIN-USMAN',
          username: 'usman',
          email: 'usman@reyrentcar.local',
          name: 'Usman — Direktur REY RENT CARS',
          role: 'director',
          passwordHash: adminCred.hash,
          passwordSalt: adminCred.salt,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, 'admins/usman');
      }
    }

    if (!schedSnap.exists()) {
      const defSched = getDefaultSchedule();
      try {
        await setDoc(schedRef, {
          ...defSched,
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, 'workSchedules/default');
      }
    }

    if (!setSnap.exists()) {
      const defSet = getDefaultSettings();
      try {
        await setDoc(setRef, {
          ...defSet,
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, 'adminSettings/default');
      }
    }

    // Create base 9 employees first so relational exists(/employees/{id}) checks pass
    const missingEmps: typeof INITIAL_EMPLOYEES = [];
    for (const emp of INITIAL_EMPLOYEES) {
      const empRef = doc(db, 'employees', emp.id);
      let snap;
      try {
        snap = await getDoc(empRef);
      } catch (error) {
        handleFirestoreError(error, OperationType.GET, `employees/${emp.id}`);
      }
      if (!snap.exists()) {
        missingEmps.push(emp);
      }
    }

    if (missingEmps.length > 0) {
      await Promise.all(
        missingEmps.map(async (emp) => {
          const uid = `USR-${emp.id}`;
          try {
            await setDoc(doc(db, 'employees', emp.id), {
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
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          } catch (error) {
            handleFirestoreError(error, OperationType.CREATE, `employees/${emp.id}`);
          }
        })
      );
    }

    // Ensure credentials and user profiles exist for any missing built-in employees
    await Promise.all(
      INITIAL_EMPLOYEES.map(async (emp) => {
        const uid = `USR-${emp.id}`;
        const credRef = doc(db, 'employeeCredentials', emp.username);
        const userRef = doc(db, 'users', uid);
        let credSnap;
        let userSnap;
        try {
          [credSnap, userSnap] = await Promise.all([getDoc(credRef), getDoc(userRef)]);
        } catch (error) {
          handleFirestoreError(error, OperationType.GET, `employeeCredentials/${emp.username}`);
        }

        if (!credSnap.exists()) {
          const cred = await hashPasswordWeb('Rey@2026');
          try {
            await setDoc(credRef, {
              username: emp.username,
              employeeId: emp.id,
              passwordHash: cred.hash,
              passwordSalt: cred.salt,
              linkedUid: uid,
              mustChangePassword: true,
              updatedAt: serverTimestamp(),
            });
          } catch (error) {
            handleFirestoreError(error, OperationType.CREATE, `employeeCredentials/${emp.username}`);
          }
        }

        if (!userSnap.exists()) {
          try {
            await setDoc(userRef, {
              uid,
              email: `${emp.username}@reyrentcar.local`,
              displayName: emp.fullName,
              role: 'employee',
              employeeId: emp.id,
              username: emp.username,
              consentBiometric: false,
              consentLocation: false,
              updatedAt: serverTimestamp(),
            });
          } catch (error) {
            handleFirestoreError(error, OperationType.CREATE, `users/${uid}`);
          }
        }
      })
    );
  })().finally(() => {
    seedPromise = null;
  });

  return seedPromise;
}

async function fetchScheduleAndSettings(): Promise<{ schedule: WorkSchedule; settings: AdminSettings }> {
  try {
    const [schedSnap, setSnap] = await Promise.all([
      getDoc(doc(db, 'workSchedules', 'default')),
      getDoc(doc(db, 'adminSettings', 'default')),
    ]);
    return {
      schedule: schedSnap.exists() ? normalizeDoc<WorkSchedule>(schedSnap.data()) : getDefaultSchedule(),
      settings: setSnap.exists() ? normalizeDoc<AdminSettings>(setSnap.data()) : getDefaultSettings(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, 'workSchedules/default');
  }
}

async function pushCloudAudit(
  actorUid: string,
  actorName: string,
  actorRole: 'admin' | 'employee',
  action: string,
  targetCollection: string,
  targetId: string,
  details: string
): Promise<void> {
  const id = `audit-${Date.now()}-${randomHex(2)}`;
  const now = getServerNow();
  try {
    await setDoc(doc(db, 'auditLogs', id), {
      id,
      actorUid: sanitizeId(actorUid, 'actor'),
      actorEmail: actorName.slice(0, 150),
      actorRole,
      action: action.slice(0, 115),
      targetCollection: targetCollection.slice(0, 60),
      targetId: targetId.slice(0, 120),
      details: details.slice(0, 390),
      timestampWib: formatWibFull(now).slice(0, 60),
      createdAt: serverTimestamp(),
    });
  } catch {
    // Non-blocking audit logging
  }
}

async function pushCloudNotification(opts: {
  targetRole: 'admin' | 'employee';
  targetEmployeeId?: string;
  uid: string;
  category: AppNotification['category'];
  title: string;
  message: string;
}): Promise<void> {
  const id = `notif-${Date.now()}-${randomHex(2)}`;
  const now = getServerNow();
  try {
    await setDoc(
      doc(db, 'notifications', id),
      omitUndefined({
        id,
        targetRole: opts.targetRole,
        targetEmployeeId: opts.targetEmployeeId,
        uid: sanitizeId(opts.uid, 'usr'),
        category: opts.category,
        title: opts.title.slice(0, 115),
        message: opts.message.slice(0, 340),
        isRead: false,
        createdAtWib: formatWibFull(now).slice(0, 60),
        createdAt: serverTimestamp(),
      })
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `notifications/${id}`);
  }
}

async function requireCloudSession(): Promise<CloudSessionPayload> {
  const token = getStoredCloudSessionToken();
  const parsed = decodeCloudSessionToken(token);
  if (!parsed) {
    throw new CloudStoreError(401, 'Sesi login telah berakhir. Silakan masuk kembali.');
  }

  if (parsed.role === 'admin') {
    let adminSnap;
    try {
      adminSnap = await getDoc(doc(db, 'admins', parsed.username));
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, `admins/${parsed.username}`);
    }
    if (!adminSnap.exists()) {
      throw new CloudStoreError(401, 'Akun admin tidak ditemukan.');
    }
    return parsed;
  }

  const empId = parsed.employeeId || '';
  if (!empId) {
    throw new CloudStoreError(401, 'Data pegawai tidak ditemukan.');
  }
  let empSnap;
  try {
    empSnap = await getDoc(doc(db, 'employees', empId));
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, `employees/${empId}`);
  }
  if (!empSnap.exists()) {
    throw new CloudStoreError(401, 'Data pegawai tidak ditemukan.');
  }
  const emp = normalizeDoc<Employee>(empSnap.data());
  if (emp.status === 'inactive') {
    throw new CloudStoreError(403, 'Akun pegawai dinonaktifkan oleh Direktur/Admin.');
  }
  return parsed;
}

export async function handleCloudApi<T>(pathWithQuery: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const [pathname, queryStr = ''] = pathWithQuery.split('?');
  const queryParams = new URLSearchParams(queryStr);
  const body =
    typeof options.body === 'string' && options.body
      ? (JSON.parse(options.body) as Record<string, unknown>)
      : {};

  // 1. LOGIN
  if (pathname === '/api/auth/login' && method === 'POST') {
    const cleanUser = sanitizeId(String(body.username || '').trim().toLowerCase(), 'u');
    const rawUser = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!rawUser || !password) {
      throw new CloudStoreError(400, 'Masukkan username dan kata sandi.');
    }

    // Trigger lazy initial seed if first run
    let adminSnap;
    try {
      adminSnap = await getDoc(doc(db, 'admins', cleanUser));
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, `admins/${cleanUser}`);
    }

    if (!adminSnap.exists() && cleanUser === 'usman') {
      await ensureCloudSeedIfNeeded();
      adminSnap = await getDoc(doc(db, 'admins', cleanUser));
    }

    if (adminSnap.exists()) {
      const admin = normalizeDoc<CloudAdminDoc>(adminSnap.data());
      const valid = await verifyPasswordWeb(password, admin.passwordSalt, admin.passwordHash);
      if (!valid) {
        throw new CloudStoreError(401, 'Username atau kata sandi salah.');
      }
      const payload = { sub: admin.uid, role: 'admin' as const, username: admin.username };
      const token = encodeSessionToken(payload);
      setStoredCloudSessionToken(token);
      await ensureCloudSeedIfNeeded();
      const { schedule, settings } = await fetchScheduleAndSettings();
      pushCloudAudit(admin.uid, admin.username, 'admin', 'Login Direktur/Admin', 'admins', admin.username, 'Login portal');
      return {
        token,
        role: 'admin',
        uid: admin.uid,
        username: admin.username,
        displayName: admin.name,
        userProfile: null,
        employee: null,
        schedule,
        settings,
      } as T;
    }

    let credSnap;
    try {
      credSnap = await getDoc(doc(db, 'employeeCredentials', cleanUser));
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, `employeeCredentials/${cleanUser}`);
    }

    if (!credSnap.exists() && INITIAL_EMPLOYEES.some((e) => e.username === cleanUser)) {
      await ensureCloudSeedIfNeeded();
      credSnap = await getDoc(doc(db, 'employeeCredentials', cleanUser));
    }

    if (!credSnap.exists()) {
      throw new CloudStoreError(401, 'Username belum terdaftar atau kata sandi salah.');
    }

    const cred = normalizeDoc<EmployeeCredential>(credSnap.data());
    const valid = await verifyPasswordWeb(password, cred.passwordSalt, cred.passwordHash);
    if (!valid) {
      throw new CloudStoreError(401, 'Username atau kata sandi salah.');
    }

    let empSnap;
    try {
      empSnap = await getDoc(doc(db, 'employees', cred.employeeId));
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, `employees/${cred.employeeId}`);
    }
    if (!empSnap.exists()) {
      throw new CloudStoreError(401, 'Profil pegawai tidak ditemukan.');
    }
    const emp = normalizeDoc<Employee>(empSnap.data());
    if (emp.status === 'inactive') {
      throw new CloudStoreError(403, `Akun ${emp.fullName} sedang dinonaktifkan. Hubungi Direktur/Admin REY RENT CARS.`);
    }

    const uid = cred.linkedUid || emp.linkedUid || `USR-${emp.id}`;
    const userRef = doc(db, 'users', uid);
    let userSnap;
    try {
      userSnap = await getDoc(userRef);
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, `users/${uid}`);
    }

    let profile: UserProfile;
    if (!userSnap.exists()) {
      profile = {
        uid,
        email: emp.email || `${cleanUser}@reyrentcar.local`,
        displayName: emp.fullName,
        role: 'employee',
        employeeId: emp.id,
        username: cleanUser,
        consentBiometric: false,
        consentLocation: false,
      };
      try {
        await setDoc(userRef, {
          ...profile,
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, `users/${uid}`);
      }
    } else {
      profile = normalizeDoc<UserProfile>(userSnap.data());
    }

    const payload = { sub: uid, role: 'employee' as const, username: cleanUser, employeeId: emp.id };
    const token = encodeSessionToken(payload);
    setStoredCloudSessionToken(token);
    const { schedule, settings } = await fetchScheduleAndSettings();
    pushCloudAudit(uid, cleanUser, 'employee', 'Login Pegawai', 'employees', emp.id, `${emp.fullName} masuk ke portal`);

    return {
      token,
      role: 'employee',
      uid,
      username: cleanUser,
      displayName: emp.fullName,
      userProfile: profile,
      employee: emp,
      schedule,
      settings,
    } as T;
  }

  // 2. LOGOUT
  if (pathname === '/api/auth/logout' && method === 'POST') {
    setStoredCloudSessionToken(null);
    return { ok: true } as T;
  }

  // 3. RESTORE SESSION
  if (pathname === '/api/auth/session' && method === 'GET') {
    const session = await requireCloudSession();
    const { schedule, settings } = await fetchScheduleAndSettings();
    if (session.role === 'admin') {
      const adminSnap = await getDoc(doc(db, 'admins', session.username));
      const admin = normalizeDoc<CloudAdminDoc>(adminSnap.data());
      return {
        role: 'admin',
        uid: admin.uid,
        username: admin.username,
        displayName: admin.name,
        userProfile: null,
        employee: null,
        schedule,
        settings,
      } as T;
    }

    const [empSnap, userSnap] = await Promise.all([
      getDoc(doc(db, 'employees', session.employeeId!)),
      getDoc(doc(db, 'users', session.sub)),
    ]);
    const emp = normalizeDoc<Employee>(empSnap.data());
    const profile = userSnap.exists() ? normalizeDoc<UserProfile>(userSnap.data()) : null;
    return {
      role: 'employee',
      uid: session.sub,
      username: session.username,
      displayName: emp.fullName,
      userProfile: profile,
      employee: emp,
      schedule,
      settings,
    } as T;
  }

  // 4. CHANGE PASSWORD
  if (pathname === '/api/auth/change-password' && method === 'POST') {
    const session = await requireCloudSession();
    const oldPassword = String(body.oldPassword || '');
    const newPassword = String(body.newPassword || '');
    if (newPassword.length < 6 || newPassword.length > 128) {
      throw new CloudStoreError(400, 'Kata sandi baru minimal 6 karakter.');
    }

    if (session.role === 'admin') {
      const adminRef = doc(db, 'admins', session.username);
      const adminSnap = await getDoc(adminRef);
      const admin = normalizeDoc<CloudAdminDoc>(adminSnap.data());
      const okOld = await verifyPasswordWeb(oldPassword, admin.passwordSalt, admin.passwordHash);
      if (!okOld) throw new CloudStoreError(400, 'Kata sandi lama Admin tidak sesuai.');
      const nextCred = await hashPasswordWeb(newPassword);
      try {
        await updateDoc(adminRef, {
          passwordHash: nextCred.hash,
          passwordSalt: nextCred.salt,
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `admins/${session.username}`);
      }
      pushCloudAudit(admin.uid, admin.username, 'admin', 'Ubah Kata Sandi Admin', 'admins', admin.username, 'Kata sandi diperbarui');
      return { ok: true } as T;
    }

    const credRef = doc(db, 'employeeCredentials', session.username);
    const credSnap = await getDoc(credRef);
    if (!credSnap.exists()) throw new CloudStoreError(404, 'Kredensial pegawai tidak ditemukan.');
    const cred = normalizeDoc<EmployeeCredential>(credSnap.data());
    const okOld = await verifyPasswordWeb(oldPassword, cred.passwordSalt, cred.passwordHash);
    if (!okOld) throw new CloudStoreError(400, 'Kata sandi lama tidak sesuai.');

    const nextCred = await hashPasswordWeb(newPassword);
    try {
      await updateDoc(credRef, {
        passwordHash: nextCred.hash,
        passwordSalt: nextCred.salt,
        mustChangePassword: false,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `employeeCredentials/${session.username}`);
    }
    pushCloudAudit(session.sub, session.username, 'employee', 'Ubah Kata Sandi Pegawai', 'employeeCredentials', session.username, 'Pembaruan kata sandi');
    return { ok: true } as T;
  }

  // 5. CONSENT
  if (pathname === '/api/auth/consent' && method === 'POST') {
    const session = await requireCloudSession();
    const nowIso = new Date().toISOString();
    const userRef = doc(db, 'users', session.sub);
    try {
      await updateDoc(userRef, {
        consentBiometric: true,
        consentLocation: true,
        consentAt: nowIso,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${session.sub}`);
    }
    return { ok: true, consentAt: nowIso } as T;
  }

  // 6. BOOTSTRAP
  if (pathname === '/api/bootstrap' && method === 'GET') {
    const session = await requireCloudSession();
    const previewEmpId = queryParams.get('previewEmployeeId') || '';
    const { schedule, settings } = await fetchScheduleAndSettings();

    if (session.role === 'admin' && !previewEmpId) {
      try {
        const [empSnap, attSnap, locSnap, tripSnap, leaveSnap, notifSnap, repSnap, auditSnap] = await Promise.all([
          getDocs(query(collection(db, 'employees'), where('status', 'in', ['active', 'inactive']), limit(100))),
          getDocs(query(collection(db, 'attendance'), where('dateWib', '>=', '2020-01-01'), orderBy('dateWib', 'desc'), limit(300))),
          getDocs(query(collection(db, 'locations'), where('lat', '>=', -90), limit(100))),
          getDocs(query(collection(db, 'trackingHistory'), where('status', 'in', ['active', 'completed', 'interrupted']), limit(200))),
          getDocs(query(collection(db, 'leaveRequests'), where('status', 'in', ['pending', 'approved', 'rejected']), limit(150))),
          getDocs(query(collection(db, 'notifications'), where('targetRole', '==', 'admin'), limit(100))),
          getDocs(query(collection(db, 'monthlyReports'), where('monthKey', '>=', '2020-01'), limit(36))),
          getDocs(query(collection(db, 'auditLogs'), where('actorRole', 'in', ['admin', 'employee']), limit(120))),
        ]);

        const employees = empSnap.docs
          .map((d) => normalizeDoc<Employee>(d.data()))
          .sort((a, b) => a.employeeCode.localeCompare(b.employeeCode));
        const attendance = attSnap.docs
          .map((d) => normalizeDoc<AttendanceRecord>(d.data()))
          .sort((a, b) => b.dateWib.localeCompare(a.dateWib));
        const locations = locSnap.docs.map((d) => normalizeDoc<EmployeeLocation>(d.data()));
        const trackingHistory = tripSnap.docs
          .map((d) => normalizeDoc<TrackingTrip>(d.data()))
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        const leaveRequests = leaveSnap.docs
          .map((d) => normalizeDoc<LeaveRequest>(d.data()))
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        const notifications = notifSnap.docs
          .map((d) => normalizeDoc<AppNotification>(d.data()))
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        const monthlyReports = repSnap.docs
          .map((d) => normalizeDoc<MonthlyReport>(d.data()))
          .sort((a, b) => b.monthKey.localeCompare(a.monthKey));
        const auditLogs = auditSnap.docs
          .map((d) => normalizeDoc<AuditLog>(d.data()))
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

        return {
          role: 'admin',
          employees,
          attendance,
          locations,
          trackingHistory,
          leaveRequests,
          notifications,
          monthlyReports,
          auditLogs,
          schedule,
          settings,
        } satisfies AdminBootstrapData as T;
      } catch (error) {
        handleFirestoreError(error, OperationType.LIST, 'bootstrap_admin');
      }
    }

    const empId = session.role === 'admin' && previewEmpId ? previewEmpId : session.employeeId || '';
    try {
      const [empSnap, attSnap, tripSnap, leaveSnap, notifSnap] = await Promise.all([
        getDoc(doc(db, 'employees', empId)),
        getDocs(query(collection(db, 'attendance'), where('employeeId', '==', empId), limit(90))),
        getDocs(query(collection(db, 'trackingHistory'), where('employeeId', '==', empId), limit(60))),
        getDocs(query(collection(db, 'leaveRequests'), where('employeeId', '==', empId), limit(60))),
        getDocs(query(collection(db, 'notifications'), where('targetEmployeeId', '==', empId), limit(50))),
      ]);

      if (!empSnap.exists()) throw new CloudStoreError(404, 'Data pegawai tidak ditemukan.');

      return {
        role: 'employee',
        employee: normalizeDoc<Employee>(empSnap.data()),
        attendance: attSnap.docs
          .map((d) => normalizeDoc<AttendanceRecord>(d.data()))
          .sort((a, b) => b.dateWib.localeCompare(a.dateWib)),
        trackingHistory: tripSnap.docs
          .map((d) => normalizeDoc<TrackingTrip>(d.data()))
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
        leaveRequests: leaveSnap.docs
          .map((d) => normalizeDoc<LeaveRequest>(d.data()))
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
        notifications: notifSnap.docs
          .map((d) => normalizeDoc<AppNotification>(d.data()))
          .filter((n) => n.targetRole === 'employee')
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
        schedule,
        settings,
      } satisfies EmployeeBootstrapData as T;
    } catch (error) {
      if (error instanceof CloudStoreError) throw error;
      handleFirestoreError(error, OperationType.LIST, 'bootstrap_employee');
    }
  }

  // 7. CHECK-IN
  if (pathname === '/api/attendance/check-in' && method === 'POST') {
    const session = await requireCloudSession();
    const targetEmpId = session.role === 'admin' && body.employeeId ? String(body.employeeId) : session.employeeId;
    if (!targetEmpId) throw new CloudStoreError(404, 'Data pegawai tidak ditemukan.');

    const empSnap = await getDoc(doc(db, 'employees', targetEmpId));
    if (!empSnap.exists()) throw new CloudStoreError(404, 'Data pegawai tidak ditemukan.');
    const emp = normalizeDoc<Employee>(empSnap.data());

    const gpsInput = body.gps && typeof body.gps === 'object' ? (body.gps as Record<string, unknown>) : body;
    const lat = Number(gpsInput.lat);
    const lng = Number(gpsInput.lng);
    const accuracy = typeof gpsInput.accuracy === 'number' && Number.isFinite(gpsInput.accuracy) ? Math.round(gpsInput.accuracy) : 0;
    const speed = typeof gpsInput.speed === 'number' && Number.isFinite(gpsInput.speed) ? Math.round(gpsInput.speed) : 0;
    const address = typeof gpsInput.address === 'string' ? gpsInput.address.slice(0, 290) : '';
    const mockSuspected = Boolean(gpsInput.mockSuspected);
    const mockReason = typeof gpsInput.mockReason === 'string' ? gpsInput.mockReason.slice(0, 190) : '';

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw new CloudStoreError(400, 'Koordinat GPS belum siap. Tekan Perbarui GPS lalu coba lagi.');
    }

    const { schedule, settings } = await fetchScheduleAndSettings();
    const isLegacyNonSpoof =
      mockReason.includes('Selisih jam') ||
      mockReason.includes('Akurasi sangat rendah') ||
      mockReason.includes('Akurasi GPS tepat 0');
    if (mockSuspected && !isLegacyNonSpoof && !settings.allowMockLocation) {
      await pushCloudNotification({
        targetRole: 'admin',
        targetEmployeeId: emp.id,
        uid: emp.linkedUid || session.sub,
        category: 'gps_alert',
        title: 'Indikasi Lokasi Palsu',
        message: `${emp.fullName} memicu deteksi lokasi palsu: ${mockReason || 'Anomali GPS'}`,
      });
      throw new CloudStoreError(403, `Absen masuk ditolak: ${mockReason || 'Terdeteksi manipulasi lokasi GPS.'}`);
    }

    const now = getServerNow();
    const dateWib = formatWibDate(now);
    const timeStr = formatWibTime(now);
    const wibDisplay = formatWibFull(now);
    const attId = `att-${emp.id}-${dateWib}`;
    const attRef = doc(db, 'attendance', attId);
    const existingSnap = await getDoc(attRef);
    const existing = existingSnap.exists() ? normalizeDoc<AttendanceRecord>(existingSnap.data()) : null;

    if (existing?.checkInTime && !existing.reClockInApproved) {
      throw new CloudStoreError(409, 'Anda sudah melakukan Absen Masuk hari ini.');
    }

    const evalIn = evaluateCheckIn(now, schedule);
    const resolvedAddress = (address || `${lat.toFixed(6)}, ${lng.toFixed(6)}`).slice(0, 290);
    const empUid = emp.linkedUid || session.sub;

    try {
      if (existingSnap.exists()) {
        await updateDoc(attRef, {
          checkInTime: timeStr,
          checkInEpoch: now.getTime(),
          checkInLat: lat,
          checkInLng: lng,
          checkInAccuracy: accuracy,
          checkInAddress: resolvedAddress,
          checkInPhoto: '',
          checkInLivenessScore: 100,
          checkInMockSuspected: mockSuspected,
          checkInMockReason: mockReason,
          checkOutTime: deleteField(),
          checkOutEpoch: deleteField(),
          checkOutLat: deleteField(),
          checkOutLng: deleteField(),
          checkOutAccuracy: deleteField(),
          checkOutAddress: deleteField(),
          workMinutes: deleteField(),
          netWorkMinutes: deleteField(),
          breakDeductedMinutes: deleteField(),
          earlyLeaveMinutes: deleteField(),
          overtimeMinutes: deleteField(),
          status: evalIn.status,
          lateMinutes: evalIn.lateMinutes,
          reClockInApproved: false,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(attRef, {
          id: attId,
          employeeId: emp.id,
          employeeName: emp.fullName,
          uid: empUid,
          dateWib,
          checkInTime: timeStr,
          checkInEpoch: now.getTime(),
          checkInLat: lat,
          checkInLng: lng,
          checkInAccuracy: accuracy,
          checkInAddress: resolvedAddress,
          checkInPhoto: '',
          checkInLivenessScore: 100,
          checkInMockSuspected: mockSuspected,
          checkInMockReason: mockReason,
          status: evalIn.status,
          lateMinutes: evalIn.lateMinutes,
          overtimeApproved: false,
          reClockInApproved: false,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, existingSnap.exists() ? OperationType.UPDATE : OperationType.CREATE, `attendance/${attId}`);
    }

    // Start automatic trip tracker if none active
    const tripsSnap = await getDocs(query(collection(db, 'trackingHistory'), where('employeeId', '==', emp.id), limit(30)));
    const activeTrip = tripsSnap.docs
      .map((d) => normalizeDoc<TrackingTrip>(d.data()))
      .find((t) => t.status === 'active');

    let tripId = activeTrip?.id || '';
    if (!tripId) {
      tripId = `trip-${emp.id}-${now.getTime()}`;
      const startPt: TrackingPoint = { lat, lng, ts: now.getTime(), wibTime: timeStr, accuracy };
      try {
        await setDoc(doc(db, 'trackingHistory', tripId), {
          id: tripId,
          employeeId: emp.id,
          employeeName: emp.fullName,
          uid: empUid,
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
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, `trackingHistory/${tripId}`);
      }
    }

    const locRef = doc(db, 'locations', emp.id);
    const locSnap = await getDoc(locRef);
    try {
      if (locSnap.exists()) {
        await updateDoc(locRef, {
          employeeName: emp.fullName,
          lat,
          lng,
          accuracy,
          speed,
          address: resolvedAddress,
          isTracking: true,
          isOnline: true,
          activeTripId: tripId,
          mockSuspected,
          lastUpdatedWib: wibDisplay.slice(0, 60),
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(locRef, {
          employeeId: emp.id,
          employeeName: emp.fullName,
          uid: empUid,
          lat,
          lng,
          accuracy,
          speed,
          address: resolvedAddress,
          isTracking: true,
          isOnline: true,
          activeTripId: tripId,
          mockSuspected,
          lastUpdatedWib: wibDisplay.slice(0, 60),
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, locSnap.exists() ? OperationType.UPDATE : OperationType.CREATE, `locations/${emp.id}`);
    }

    await pushCloudNotification({
      targetRole: 'admin',
      targetEmployeeId: emp.id,
      uid: empUid,
      category: evalIn.isLate ? 'late' : 'check_in',
      title: evalIn.isLate ? 'Pegawai Terlambat Masuk (Tracker Aktif)' : 'Pegawai Mulai Absen Masuk',
      message: `${emp.fullName} absen masuk pukul ${timeStr} WIB di ${resolvedAddress}${
        evalIn.isLate ? ` (Terlambat ${evalIn.lateMinutes} menit)` : ''
      }.`,
    });
    pushCloudAudit(session.sub, emp.username, session.role, 'Absen Masuk & Tracker Otomatis', 'attendance', attId, `Absen masuk ${timeStr} WIB`);

    return { ok: true, timeStr } as T;
  }

  // 8. CHECK-OUT
  if (pathname === '/api/attendance/check-out' && method === 'POST') {
    const session = await requireCloudSession();
    const targetEmpId = session.role === 'admin' && body.employeeId ? String(body.employeeId) : session.employeeId;
    if (!targetEmpId) throw new CloudStoreError(404, 'Data pegawai tidak ditemukan.');

    const empSnap = await getDoc(doc(db, 'employees', targetEmpId));
    if (!empSnap.exists()) throw new CloudStoreError(404, 'Data pegawai tidak ditemukan.');
    const emp = normalizeDoc<Employee>(empSnap.data());

    const gpsInput = body.gps && typeof body.gps === 'object' ? (body.gps as Record<string, unknown>) : body;
    const lat = Number(gpsInput.lat);
    const lng = Number(gpsInput.lng);
    const accuracy = typeof gpsInput.accuracy === 'number' && Number.isFinite(gpsInput.accuracy) ? Math.round(gpsInput.accuracy) : 0;
    const address = typeof gpsInput.address === 'string' ? gpsInput.address.slice(0, 290) : '';
    const mockSuspected = Boolean(gpsInput.mockSuspected);
    const mockReason = typeof gpsInput.mockReason === 'string' ? gpsInput.mockReason.slice(0, 190) : '';

    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw new CloudStoreError(400, 'Koordinat GPS belum siap. Tekan Perbarui GPS lalu coba lagi.');
    }

    const now = getServerNow();
    const dateWib = formatWibDate(now);
    const timeStr = formatWibTime(now);
    const wibDisplay = formatWibFull(now);
    const attId = `att-${emp.id}-${dateWib}`;
    const attRef = doc(db, 'attendance', attId);
    const existingSnap = await getDoc(attRef);
    const existing = existingSnap.exists() ? normalizeDoc<AttendanceRecord>(existingSnap.data()) : null;

    if (!existing?.checkInTime) {
      throw new CloudStoreError(400, 'Anda belum melakukan Absen Masuk hari ini.');
    }
    if (existing.checkOutTime && !existing.reClockInApproved) {
      throw new CloudStoreError(409, 'Anda sudah melakukan Absen Pulang hari ini.');
    }

    const { schedule } = await fetchScheduleAndSettings();
    const evalOut = evaluateCheckOut(
      existing.checkInEpoch || now.getTime(),
      now.getTime(),
      existing.lateMinutes || 0,
      schedule,
      Boolean(existing.overtimeApproved)
    );
    const resolvedAddress = (address || `${lat.toFixed(6)}, ${lng.toFixed(6)}`).slice(0, 290);
    const empUid = emp.linkedUid || session.sub;

    try {
      await updateDoc(attRef, {
        checkOutTime: timeStr,
        checkOutEpoch: now.getTime(),
        checkOutLat: lat,
        checkOutLng: lng,
        checkOutAccuracy: accuracy,
        checkOutAddress: resolvedAddress,
        checkOutPhoto: '',
        checkOutLivenessScore: 100,
        checkOutMockSuspected: mockSuspected,
        checkOutMockReason: mockReason,
        workMinutes: evalOut.workMinutes,
        netWorkMinutes: evalOut.netWorkMinutes,
        breakDeductedMinutes: evalOut.breakDeductedMinutes,
        earlyLeaveMinutes: evalOut.earlyLeaveMinutes,
        overtimeMinutes: evalOut.overtimeMinutes,
        status: evalOut.status,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `attendance/${attId}`);
    }

    // Complete all active trips for this employee
    const tripsSnap = await getDocs(query(collection(db, 'trackingHistory'), where('employeeId', '==', emp.id), limit(30)));
    for (const d of tripsSnap.docs) {
      const trip = normalizeDoc<TrackingTrip>(d.data());
      if (trip.status === 'active') {
        const pts = Array.isArray(trip.points) ? trip.points : [];
        const lastPt = pts[pts.length - 1];
        const segKm = lastPt ? haversineDistanceKm(lastPt.lat, lastPt.lng, lat, lng) : 0;
        const nextDist = Math.round(((trip.distanceKm || 0) + segKm) * 100) / 100;
        const nextPts = [...pts, { lat, lng, ts: now.getTime(), wibTime: timeStr, accuracy }].slice(-250);
        try {
          await updateDoc(doc(db, 'trackingHistory', trip.id), {
            status: 'completed',
            endTimeWib: timeStr,
            endLat: lat,
            endLng: lng,
            endAddress: resolvedAddress,
            distanceKm: nextDist,
            points: nextPts,
            pointsCount: nextPts.length,
            updatedAt: serverTimestamp(),
          });
        } catch (error) {
          handleFirestoreError(error, OperationType.UPDATE, `trackingHistory/${trip.id}`);
        }
      }
    }

    const locRef = doc(db, 'locations', emp.id);
    const locSnap = await getDoc(locRef);
    try {
      if (locSnap.exists()) {
        await updateDoc(locRef, {
          employeeName: emp.fullName,
          lat,
          lng,
          accuracy,
          speed: 0,
          address: resolvedAddress,
          isTracking: false,
          isOnline: true,
          activeTripId: '',
          mockSuspected,
          lastUpdatedWib: wibDisplay.slice(0, 60),
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(locRef, {
          employeeId: emp.id,
          employeeName: emp.fullName,
          uid: empUid,
          lat,
          lng,
          accuracy,
          speed: 0,
          address: resolvedAddress,
          isTracking: false,
          isOnline: true,
          activeTripId: '',
          mockSuspected,
          lastUpdatedWib: wibDisplay.slice(0, 60),
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, locSnap.exists() ? OperationType.UPDATE : OperationType.CREATE, `locations/${emp.id}`);
    }

    await pushCloudNotification({
      targetRole: 'admin',
      targetEmployeeId: emp.id,
      uid: empUid,
      category: 'check_out',
      title: 'Pegawai Absen Pulang',
      message: `${emp.fullName} absen pulang pukul ${timeStr} WIB. Kerja bersih: ${formatMinutesToDuration(evalOut.netWorkMinutes)}.`,
    });
    pushCloudAudit(session.sub, emp.username, session.role, 'Absen Pulang', 'attendance', attId, `Absen pulang ${timeStr} WIB`);

    return { ok: true, timeStr } as T;
  }

  // 9. AUTO-PING
  if ((pathname === '/api/tracking/auto-ping' || /^\/api\/tracking\/[^/]+\/point$/.test(pathname)) && method === 'POST') {
    const session = await requireCloudSession();
    const empId = session.employeeId || '';
    if (!empId) throw new CloudStoreError(404, 'Data pegawai tidak ditemukan.');

    const empSnap = await getDoc(doc(db, 'employees', empId));
    if (!empSnap.exists()) throw new CloudStoreError(404, 'Data pegawai tidak ditemukan.');
    const emp = normalizeDoc<Employee>(empSnap.data());

    const lat = Number(body.lat);
    const lng = Number(body.lng);
    const accuracy = typeof body.accuracy === 'number' && Number.isFinite(body.accuracy) ? Math.round(body.accuracy) : 0;
    const speed = typeof body.speed === 'number' && Number.isFinite(body.speed) ? Math.round(body.speed) : 0;
    const address = typeof body.address === 'string' ? body.address.slice(0, 290) : '';
    const mockSuspected = Boolean(body.mockSuspected);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw new CloudStoreError(400, 'Koordinat GPS tidak valid.');
    }

    const now = getServerNow();
    const dateWib = formatWibDate(now);
    const timeStr = formatWibTime(now);
    const wibDisplay = formatWibFull(now);
    const attId = `att-${emp.id}-${dateWib}`;
    const attSnap = await getDoc(doc(db, 'attendance', attId));
    const todayAtt = attSnap.exists() ? normalizeDoc<AttendanceRecord>(attSnap.data()) : null;
    const isWorkingNow = Boolean(todayAtt?.checkInTime && !todayAtt?.checkOutTime);
    const empUid = emp.linkedUid || session.sub;

    const tripsSnap = await getDocs(query(collection(db, 'trackingHistory'), where('employeeId', '==', emp.id), limit(30)));
    let activeTrip = tripsSnap.docs
      .map((d) => normalizeDoc<TrackingTrip>(d.data()))
      .find((t) => t.status === 'active');

    if (isWorkingNow) {
      if (!activeTrip) {
        const tripId = `trip-auto-${emp.id}-${now.getTime()}`;
        const startPt: TrackingPoint = { lat, lng, ts: now.getTime(), wibTime: timeStr, accuracy };
        const newTrip: TrackingTrip = {
          id: tripId,
          employeeId: emp.id,
          employeeName: emp.fullName,
          uid: empUid,
          dateWib,
          purpose: 'Tugas Harian (Tracker Otomatis)',
          status: 'active',
          startTimeWib: timeStr,
          startLat: lat,
          startLng: lng,
          startAddress: (address || `${lat.toFixed(6)}, ${lng.toFixed(6)}`).slice(0, 290),
          distanceKm: 0,
          pointsCount: 1,
          points: [startPt],
        };
        try {
          await setDoc(doc(db, 'trackingHistory', tripId), {
            ...newTrip,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          activeTrip = newTrip;
        } catch (error) {
          handleFirestoreError(error, OperationType.CREATE, `trackingHistory/${tripId}`);
        }
      } else {
        const pts = Array.isArray(activeTrip.points) ? activeTrip.points : [];
        const lastPt = pts[pts.length - 1];
        const segKm = lastPt ? haversineDistanceKm(lastPt.lat, lastPt.lng, lat, lng) : 0;
        if (!lastPt || segKm >= 0.015 || now.getTime() - lastPt.ts >= 14000) {
          const nextDist = Math.round(((activeTrip.distanceKm || 0) + segKm) * 100) / 100;
          const nextPts = [...pts, { lat, lng, ts: now.getTime(), wibTime: timeStr, accuracy }].slice(-250);
          try {
            await updateDoc(doc(db, 'trackingHistory', activeTrip.id), {
              distanceKm: nextDist,
              points: nextPts,
              pointsCount: nextPts.length,
              updatedAt: serverTimestamp(),
            });
          } catch (error) {
            handleFirestoreError(error, OperationType.UPDATE, `trackingHistory/${activeTrip.id}`);
          }
        }
      }
    }

    const locRef = doc(db, 'locations', emp.id);
    const locSnap = await getDoc(locRef);
    const resolvedAddr = (
      address ||
      (activeTrip ? `Tracker Otomatis · ${activeTrip.purpose}` : `${lat.toFixed(5)}, ${lng.toFixed(5)}`)
    ).slice(0, 290);

    try {
      if (locSnap.exists()) {
        await updateDoc(locRef, {
          employeeName: emp.fullName,
          lat,
          lng,
          accuracy,
          speed,
          address: resolvedAddr,
          isTracking: Boolean(activeTrip),
          isOnline: true,
          activeTripId: activeTrip?.id || '',
          mockSuspected,
          lastUpdatedWib: wibDisplay.slice(0, 60),
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(locRef, {
          employeeId: emp.id,
          employeeName: emp.fullName,
          uid: empUid,
          lat,
          lng,
          accuracy,
          speed,
          address: resolvedAddr,
          isTracking: Boolean(activeTrip),
          isOnline: true,
          activeTripId: activeTrip?.id || '',
          mockSuspected,
          lastUpdatedWib: wibDisplay.slice(0, 60),
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, locSnap.exists() ? OperationType.UPDATE : OperationType.CREATE, `locations/${emp.id}`);
    }

    return { ok: true, isTracking: isWorkingNow } as T;
  }

  // 10. PRESENCE
  if (pathname === '/api/employee/presence' && method === 'POST') {
    const session = await requireCloudSession();
    if (session.employeeId) {
      const locRef = doc(db, 'locations', session.employeeId);
      const locSnap = await getDoc(locRef);
      if (locSnap.exists()) {
        try {
          await updateDoc(locRef, {
            isOnline: Boolean(body.isOnline),
            updatedAt: serverTimestamp(),
          });
        } catch {
          // Non-blocking
        }
      }
    }
    return { ok: true } as T;
  }

  // 11. LEAVE REQUESTS
  if (pathname === '/api/leave-requests' && method === 'POST') {
    const session = await requireCloudSession();
    const targetEmpId = session.role === 'admin' && body.employeeId ? String(body.employeeId) : session.employeeId;
    if (!targetEmpId) throw new CloudStoreError(404, 'Pegawai tidak ditemukan.');

    const empSnap = await getDoc(doc(db, 'employees', targetEmpId));
    if (!empSnap.exists()) throw new CloudStoreError(404, 'Pegawai tidak ditemukan.');
    const emp = normalizeDoc<Employee>(empSnap.data());

    const type = String(body.type || '') as LeaveRequest['type'];
    const startDate = String(body.startDate || '').slice(0, 10);
    const endDate = String(body.endDate || '').slice(0, 10);
    const reason = String(body.reason || '').trim().slice(0, 490);
    if (!type || startDate.length !== 10 || endDate.length !== 10 || reason.length < 3) {
      throw new CloudStoreError(400, 'Lengkapi jenis izin, tanggal, dan alasan minimal 3 karakter.');
    }

    const reqId = `leave-${emp.id}-${Date.now()}`;
    const empUid = emp.linkedUid || session.sub;
    try {
      await setDoc(doc(db, 'leaveRequests', reqId), {
        id: reqId,
        employeeId: emp.id,
        employeeName: emp.fullName,
        uid: empUid,
        type,
        startDate,
        endDate,
        reason,
        attachmentName: String(body.attachmentName || '').slice(0, 150),
        attachmentType: String(body.attachmentType || '').slice(0, 60),
        attachmentData: String(body.attachmentData || '').slice(0, 640000),
        status: 'pending',
        adminNote: '',
        reviewedBy: '',
        reviewedAt: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `leaveRequests/${reqId}`);
    }

    await pushCloudNotification({
      targetRole: 'admin',
      targetEmployeeId: emp.id,
      uid: empUid,
      category: 'leave',
      title: `Pengajuan ${type.replace('_', ' ')}`,
      message: `${emp.fullName} mengajukan ${type.replace('_', ' ')} (${startDate} s/d ${endDate}).`,
    });
    return { ok: true, id: reqId } as T;
  }

  // 12. ADMIN ALERT NOTIFICATION
  if (pathname === '/api/notifications/admin-alert' && method === 'POST') {
    const session = await requireCloudSession();
    const title = String(body.title || '');
    const message = String(body.message || '');
    if (!title || !message) throw new CloudStoreError(400, 'Judul dan pesan notifikasi wajib diisi.');
    await pushCloudNotification({
      targetRole: 'admin',
      targetEmployeeId: session.employeeId,
      uid: session.sub,
      category: (body.category as AppNotification['category']) || 'system',
      title,
      message,
    });
    return { ok: true } as T;
  }

  // 13. ADMIN: CREATE EMPLOYEE
  if (pathname === '/api/employees' && method === 'POST') {
    const session = await requireCloudSession();
    if (session.role !== 'admin') throw new CloudStoreError(403, 'Akses ditolak.');

    const fullName = String(body.fullName || '').trim().slice(0, 115);
    const username = sanitizeId(String(body.username || '').trim().toLowerCase(), 'emp').slice(0, 60);
    const phone = String(body.phone || '').trim().slice(0, 30);
    const position = (String(body.position || '').trim() || 'Driver Operasional').slice(0, 75);
    const status = body.status === 'inactive' ? 'inactive' : 'active';
    const initialPass = String(body.password || '').trim() || 'Rey@2026';

    if (fullName.length < 2 || username.length < 2 || phone.length < 6) {
      throw new CloudStoreError(400, 'Lengkapi nama lengkap, username valid, dan nomor HP.');
    }

    const [dupAdmin, dupCred, allEmpsSnap] = await Promise.all([
      getDoc(doc(db, 'admins', username)),
      getDoc(doc(db, 'employeeCredentials', username)),
      getDocs(query(collection(db, 'employees'), where('status', 'in', ['active', 'inactive']), limit(100))),
    ]);
    if (dupAdmin.exists() || dupCred.exists()) {
      throw new CloudStoreError(409, `Username "${username}" sudah digunakan.`);
    }

    const nextNum = allEmpsSnap.size + 1;
    const empId = `EMP-${String(nextNum).padStart(3, '0')}-${Date.now().toString().slice(-3)}`;
    const empCode = `RRC-${String(nextNum).padStart(3, '0')}`;
    const uid = `USR-${empId}`;
    const passCred = await hashPasswordWeb(initialPass);

    const newEmployee: Employee = {
      id: empId,
      employeeCode: empCode,
      fullName,
      username,
      email: '',
      phone,
      position,
      status,
      photoUrl: '',
      faceEnrolled: false,
      faceSignature: [],
      linkedUid: uid,
    };

    try {
      // Write employee doc FIRST so relational exists() passes for credentials
      await setDoc(doc(db, 'employees', empId), {
        ...newEmployee,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await Promise.all([
        setDoc(doc(db, 'employeeCredentials', username), {
          username,
          employeeId: empId,
          passwordHash: passCred.hash,
          passwordSalt: passCred.salt,
          linkedUid: uid,
          mustChangePassword: true,
          updatedAt: serverTimestamp(),
        }),
        setDoc(doc(db, 'users', uid), {
          uid,
          email: `${username}@reyrentcar.local`,
          displayName: fullName,
          role: 'employee',
          employeeId: empId,
          username,
          consentBiometric: false,
          consentLocation: false,
          updatedAt: serverTimestamp(),
        }),
      ]);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, `employees/${empId}`);
    }

    return { ok: true, employee: newEmployee } as T;
  }

  // 14. ADMIN: UPDATE / DELETE EMPLOYEE
  const empMatch = pathname.match(/^\/api\/employees\/([^/]+)$/);
  if (empMatch && method === 'PUT') {
    const session = await requireCloudSession();
    if (session.role !== 'admin') throw new CloudStoreError(403, 'Akses ditolak.');
    const empId = decodeURIComponent(empMatch[1]);
    const empRef = doc(db, 'employees', empId);
    const empSnap = await getDoc(empRef);
    if (!empSnap.exists()) throw new CloudStoreError(404, 'Pegawai tidak ditemukan.');
    const emp = normalizeDoc<Employee>(empSnap.data());

    const fullName = (String(body.fullName || emp.fullName).trim()).slice(0, 115);
    const phone = (String(body.phone || emp.phone).trim()).slice(0, 30);
    const position = (String(body.position || emp.position).trim() || 'Driver Operasional').slice(0, 75);
    const status = body.status === 'inactive' ? 'inactive' : 'active';

    try {
      await updateDoc(empRef, {
        fullName,
        phone,
        position,
        status,
        updatedAt: serverTimestamp(),
      });
      const newPass = String(body.password || '').trim();
      if (newPass.length >= 6) {
        const nextCred = await hashPasswordWeb(newPass);
        await updateDoc(doc(db, 'employeeCredentials', emp.username), {
          passwordHash: nextCred.hash,
          passwordSalt: nextCred.salt,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `employees/${empId}`);
    }
    return { ok: true, employee: { ...emp, fullName, phone, position, status } } as T;
  }

  if (empMatch && method === 'DELETE') {
    const session = await requireCloudSession();
    if (session.role !== 'admin') throw new CloudStoreError(403, 'Akses ditolak.');
    const empId = decodeURIComponent(empMatch[1]);
    const empSnap = await getDoc(doc(db, 'employees', empId));
    if (!empSnap.exists()) throw new CloudStoreError(404, 'Pegawai tidak ditemukan.');
    const emp = normalizeDoc<Employee>(empSnap.data());

    try {
      await Promise.all([
        deleteDoc(doc(db, 'employees', empId)),
        deleteDoc(doc(db, 'employeeCredentials', emp.username)).catch(() => {}),
        emp.linkedUid ? deleteDoc(doc(db, 'users', emp.linkedUid)).catch(() => {}) : Promise.resolve(),
        deleteDoc(doc(db, 'locations', empId)).catch(() => {}),
      ]);
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `employees/${empId}`);
    }
    return { ok: true } as T;
  }

  // 15. ADMIN: RESET EMPLOYEE PASSWORD
  const resetMatch = pathname.match(/^\/api\/employees\/([^/]+)\/reset-password$/);
  if (resetMatch && method === 'POST') {
    const session = await requireCloudSession();
    if (session.role !== 'admin') throw new CloudStoreError(403, 'Akses ditolak.');
    const empId = decodeURIComponent(resetMatch[1]);
    const empSnap = await getDoc(doc(db, 'employees', empId));
    if (!empSnap.exists()) throw new CloudStoreError(404, 'Pegawai tidak ditemukan.');
    const emp = normalizeDoc<Employee>(empSnap.data());
    const nextCred = await hashPasswordWeb(String(body.password || 'Rey@2026'));

    const credRef = doc(db, 'employeeCredentials', emp.username);
    const credSnap = await getDoc(credRef);
    try {
      if (credSnap.exists()) {
        await updateDoc(credRef, {
          passwordHash: nextCred.hash,
          passwordSalt: nextCred.salt,
          mustChangePassword: true,
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(credRef, {
          username: emp.username,
          employeeId: emp.id,
          passwordHash: nextCred.hash,
          passwordSalt: nextCred.salt,
          linkedUid: emp.linkedUid || `USR-${emp.id}`,
          mustChangePassword: true,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `employeeCredentials/${emp.username}`);
    }
    return { ok: true } as T;
  }

  // 16. ADMIN: REVIEW LEAVE
  const leaveReviewMatch = pathname.match(/^\/api\/leave-requests\/([^/]+)\/review$/);
  if (leaveReviewMatch && method === 'POST') {
    const session = await requireCloudSession();
    if (session.role !== 'admin') throw new CloudStoreError(403, 'Akses ditolak.');
    const reqId = decodeURIComponent(leaveReviewMatch[1]);
    const leaveRef = doc(db, 'leaveRequests', reqId);
    const leaveSnap = await getDoc(leaveRef);
    if (!leaveSnap.exists()) throw new CloudStoreError(404, 'Pengajuan izin tidak ditemukan.');
    const leave = normalizeDoc<LeaveRequest>(leaveSnap.data());

    const decision = body.decision === 'approved' ? 'approved' : 'rejected';
    const adminNote = String(body.adminNote || '').trim().slice(0, 290);
    const adminSnap = await getDoc(doc(db, 'admins', session.username));
    const reviewer = adminSnap.exists()
      ? normalizeDoc<CloudAdminDoc>(adminSnap.data()).name
      : 'Direktur REY RENT CARS';

    try {
      await updateDoc(leaveRef, {
        status: decision,
        adminNote,
        reviewedBy: reviewer.slice(0, 115),
        reviewedAt: formatWibFull(getServerNow()).slice(0, 60),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `leaveRequests/${reqId}`);
    }

    await pushCloudNotification({
      targetRole: 'employee',
      targetEmployeeId: leave.employeeId,
      uid: leave.uid,
      category: 'leave',
      title: decision === 'approved' ? 'Pengajuan Disetujui' : 'Pengajuan Ditolak',
      message: `Pengajuan ${leave.type.replace('_', ' ')} (${leave.startDate}) ${
        decision === 'approved' ? 'DISETUJUI' : 'DITOLAK'
      }${adminNote ? `. Catatan: ${adminNote}` : ''}`,
    });
    return { ok: true } as T;
  }

  // 17. ADMIN: APPROVE OVERTIME / ALLOW RE-CLOCKIN
  const overtimeMatch = pathname.match(/^\/api\/attendance\/([^/]+)\/approve-overtime$/);
  if (overtimeMatch && method === 'POST') {
    const session = await requireCloudSession();
    if (session.role !== 'admin') throw new CloudStoreError(403, 'Akses ditolak.');
    const attId = decodeURIComponent(overtimeMatch[1]);
    const attRef = doc(db, 'attendance', attId);
    const attSnap = await getDoc(attRef);
    if (!attSnap.exists()) throw new CloudStoreError(404, 'Catatan absensi tidak ditemukan.');
    const att = normalizeDoc<AttendanceRecord>(attSnap.data());
    try {
      await updateDoc(attRef, {
        overtimeApproved: true,
        ...((att.overtimeMinutes || 0) > 0 ? { status: 'lembur' } : {}),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `attendance/${attId}`);
    }
    return { ok: true } as T;
  }

  const reclockMatch = pathname.match(/^\/api\/attendance\/([^/]+)\/allow-reclockin$/);
  if (reclockMatch && method === 'POST') {
    const session = await requireCloudSession();
    if (session.role !== 'admin') throw new CloudStoreError(403, 'Akses ditolak.');
    const attId = decodeURIComponent(reclockMatch[1]);
    const attRef = doc(db, 'attendance', attId);
    const attSnap = await getDoc(attRef);
    if (!attSnap.exists()) throw new CloudStoreError(404, 'Catatan absensi tidak ditemukan.');
    try {
      await updateDoc(attRef, {
        reClockInApproved: true,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `attendance/${attId}`);
    }
    return { ok: true } as T;
  }

  // 18. ADMIN: SCHEDULE & SETTINGS
  if (pathname === '/api/schedule' && method === 'PUT') {
    const session = await requireCloudSession();
    if (session.role !== 'admin') throw new CloudStoreError(403, 'Akses ditolak.');
    const { schedule: curr } = await fetchScheduleAndSettings();
    const nextSchedule: WorkSchedule = {
      ...curr,
      ...(body as Partial<WorkSchedule>),
      id: 'default',
      timezone: 'Asia/Jakarta',
    };
    const schedRef = doc(db, 'workSchedules', 'default');
    const schedSnap = await getDoc(schedRef);
    try {
      if (schedSnap.exists()) {
        await updateDoc(schedRef, {
          name: String(nextSchedule.name).slice(0, 95),
          startTime: String(nextSchedule.startTime).slice(0, 5),
          endTime: String(nextSchedule.endTime).slice(0, 5),
          lateToleranceMinutes: Number(nextSchedule.lateToleranceMinutes),
          breakMinutes: Number(nextSchedule.breakMinutes),
          breakThresholdHours: Number(nextSchedule.breakThresholdHours),
          overtimeMinMinutes: Number(nextSchedule.overtimeMinMinutes),
          requireOvertimeApproval: Boolean(nextSchedule.requireOvertimeApproval),
          timezone: 'Asia/Jakarta',
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(schedRef, {
          ...nextSchedule,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, 'workSchedules/default');
    }
    return { ok: true, schedule: nextSchedule } as T;
  }

  if (pathname === '/api/settings' && method === 'PUT') {
    const session = await requireCloudSession();
    if (session.role !== 'admin') throw new CloudStoreError(403, 'Akses ditolak.');
    const { settings: curr } = await fetchScheduleAndSettings();
    const nextSettings: AdminSettings = {
      ...curr,
      ...(body as Partial<AdminSettings>),
      id: 'default',
      timezone: 'Asia/Jakarta',
    };
    const setRef = doc(db, 'adminSettings', 'default');
    const setSnap = await getDoc(setRef);
    try {
      if (setSnap.exists()) {
        await updateDoc(setRef, {
          companyName: String(nextSettings.companyName).slice(0, 95),
          tagline: String(nextSettings.tagline).slice(0, 155),
          timezone: 'Asia/Jakarta',
          privacyPolicyText: String(nextSettings.privacyPolicyText).slice(0, 2900),
          dataRetentionDays: Number(nextSettings.dataRetentionDays),
          allowMockLocation: Boolean(nextSettings.allowMockLocation),
          requireConsent: Boolean(nextSettings.requireConsent),
          updatedAt: serverTimestamp(),
        });
      } else {
        await setDoc(setRef, {
          ...nextSettings,
          updatedAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, 'adminSettings/default');
    }
    return { ok: true, settings: nextSettings } as T;
  }

  // 19. MONTHLY REPORTS & NOTIFICATIONS & BACKUP
  if (pathname === '/api/reports/monthly' && method === 'POST') {
    const session = await requireCloudSession();
    if (session.role !== 'admin') throw new CloudStoreError(403, 'Akses ditolak.');
    const monthKey = String(body.monthKey || '').slice(0, 7);
    const repId = `rep-${sanitizeId(monthKey, 'm')}`;
    const repRef = doc(db, 'monthlyReports', repId);
    const repSnap = await getDoc(repRef);
    const adminSnap = await getDoc(doc(db, 'admins', session.username));
    const genBy = adminSnap.exists()
      ? normalizeDoc<CloudAdminDoc>(adminSnap.data()).name
      : 'Direktur REY RENT CARS';
    const data = {
      generatedBy: genBy.slice(0, 115),
      totalEmployees: Number(body.totalEmployees || 0),
      attendanceRate: Number(body.attendanceRate || 0),
      totalHours: Number(body.totalHours || 0),
      summaryText: String(body.summaryText || '').slice(0, 1900),
    };
    try {
      if (repSnap.exists()) {
        await updateDoc(repRef, data);
      } else {
        await setDoc(repRef, {
          id: repId,
          monthKey,
          ...data,
          createdAt: serverTimestamp(),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `monthlyReports/${repId}`);
    }
    return { ok: true } as T;
  }

  const readNotifMatch = pathname.match(/^\/api\/notifications\/([^/]+)\/read$/);
  if (readNotifMatch && method === 'POST') {
    await requireCloudSession();
    const id = decodeURIComponent(readNotifMatch[1]);
    try {
      await updateDoc(doc(db, 'notifications', id), { isRead: true });
    } catch {
      // Ignore if already removed
    }
    return { ok: true } as T;
  }

  if (pathname === '/api/notifications/read-all' && method === 'POST') {
    const session = await requireCloudSession();
    if (session.role !== 'admin') throw new CloudStoreError(403, 'Akses ditolak.');
    const notifSnap = await getDocs(query(collection(db, 'notifications'), where('targetRole', '==', 'admin'), limit(100)));
    await Promise.all(
      notifSnap.docs
        .filter((d) => !d.data().isRead)
        .map((d) => updateDoc(doc(db, 'notifications', d.id), { isRead: true }).catch(() => {}))
    );
    return { ok: true } as T;
  }

  if (pathname === '/api/backup' && method === 'GET') {
    const session = await requireCloudSession();
    if (session.role !== 'admin') throw new CloudStoreError(403, 'Akses ditolak.');
    const boot = await handleCloudApi<AdminBootstrapData>('/api/bootstrap', { method: 'GET' });
    return {
      exportedAtWib: formatWibFull(getServerNow()),
      company: 'REY RENT CARS',
      employees: boot.employees,
      attendance: boot.attendance,
      trackingHistory: boot.trackingHistory,
      leaveRequests: boot.leaveRequests,
      workSchedule: boot.schedule,
      settings: boot.settings,
    } as T;
  }

  throw new CloudStoreError(404, `Endpoint ${pathname} tidak tersedia.`);
}

// --- REALTIME FIRESTORE SUBSCRIPTIONS FOR CROSS-DEVICE PARITY ---

export function subscribeEmployeeRealtime(
  employeeId: string,
  uid: string,
  callbacks: {
    onEmployee?: (emp: Employee) => void;
    onUserProfile?: (profile: UserProfile) => void;
    onAttendance?: (items: AttendanceRecord[]) => void;
    onTrips?: (items: TrackingTrip[]) => void;
    onLeaves?: (items: LeaveRequest[]) => void;
    onNotifications?: (items: AppNotification[]) => void;
    onSchedule?: (s: WorkSchedule) => void;
    onSettings?: (s: AdminSettings) => void;
  }
): Unsubscribe {
  const unsubs: Unsubscribe[] = [];

  if (employeeId) {
    if (callbacks.onEmployee) {
      unsubs.push(
        onSnapshot(
          doc(db, 'employees', employeeId),
          (snap) => {
            if (snap.exists()) callbacks.onEmployee?.(normalizeDoc<Employee>(snap.data()));
          },
          (error) => handleFirestoreError(error, OperationType.GET, `employees/${employeeId}`)
        )
      );
    }

    if (callbacks.onAttendance) {
      unsubs.push(
        onSnapshot(
          query(collection(db, 'attendance'), where('employeeId', '==', employeeId), limit(90)),
          (snap) => {
            const items = snap.docs
              .map((d) => normalizeDoc<AttendanceRecord>(d.data()))
              .sort((a, b) => b.dateWib.localeCompare(a.dateWib));
            callbacks.onAttendance?.(items);
          },
          (error) => handleFirestoreError(error, OperationType.LIST, 'attendance')
        )
      );
    }

    if (callbacks.onTrips) {
      unsubs.push(
        onSnapshot(
          query(collection(db, 'trackingHistory'), where('employeeId', '==', employeeId), limit(60)),
          (snap) => {
            const items = snap.docs
              .map((d) => normalizeDoc<TrackingTrip>(d.data()))
              .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
            callbacks.onTrips?.(items);
          },
          (error) => handleFirestoreError(error, OperationType.LIST, 'trackingHistory')
        )
      );
    }

    if (callbacks.onLeaves) {
      unsubs.push(
        onSnapshot(
          query(collection(db, 'leaveRequests'), where('employeeId', '==', employeeId), limit(60)),
          (snap) => {
            const items = snap.docs
              .map((d) => normalizeDoc<LeaveRequest>(d.data()))
              .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
            callbacks.onLeaves?.(items);
          },
          (error) => handleFirestoreError(error, OperationType.LIST, 'leaveRequests')
        )
      );
    }

    if (callbacks.onNotifications) {
      unsubs.push(
        onSnapshot(
          query(collection(db, 'notifications'), where('targetEmployeeId', '==', employeeId), limit(50)),
          (snap) => {
            const items = snap.docs
              .map((d) => normalizeDoc<AppNotification>(d.data()))
              .filter((n) => n.targetRole === 'employee')
              .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
            callbacks.onNotifications?.(items);
          },
          (error) => handleFirestoreError(error, OperationType.LIST, 'notifications')
        )
      );
    }
  }

  if (uid && callbacks.onUserProfile) {
    unsubs.push(
      onSnapshot(
        doc(db, 'users', uid),
        (snap) => {
          if (snap.exists()) callbacks.onUserProfile?.(normalizeDoc<UserProfile>(snap.data()));
        },
        (error) => handleFirestoreError(error, OperationType.GET, `users/${uid}`)
      )
    );
  }

  if (callbacks.onSchedule) {
    unsubs.push(
      onSnapshot(
        doc(db, 'workSchedules', 'default'),
        (snap) => {
          if (snap.exists()) callbacks.onSchedule?.(normalizeDoc<WorkSchedule>(snap.data()));
        },
        (error) => handleFirestoreError(error, OperationType.GET, 'workSchedules/default')
      )
    );
  }

  if (callbacks.onSettings) {
    unsubs.push(
      onSnapshot(
        doc(db, 'adminSettings', 'default'),
        (snap) => {
          if (snap.exists()) callbacks.onSettings?.(normalizeDoc<AdminSettings>(snap.data()));
        },
        (error) => handleFirestoreError(error, OperationType.GET, 'adminSettings/default')
      )
    );
  }

  return () => {
    for (const u of unsubs) u();
  };
}

export function subscribeAdminRealtime(callbacks: {
  onEmployees?: (items: Employee[]) => void;
  onAttendance?: (items: AttendanceRecord[]) => void;
  onLocations?: (items: EmployeeLocation[]) => void;
  onTrips?: (items: TrackingTrip[]) => void;
  onLeaves?: (items: LeaveRequest[]) => void;
  onNotifications?: (items: AppNotification[]) => void;
  onMonthlyReports?: (items: MonthlyReport[]) => void;
  onAuditLogs?: (items: AuditLog[]) => void;
  onSchedule?: (s: WorkSchedule) => void;
  onSettings?: (s: AdminSettings) => void;
}): Unsubscribe {
  const unsubs: Unsubscribe[] = [];

  unsubs.push(
    onSnapshot(
      query(collection(db, 'employees'), where('status', 'in', ['active', 'inactive']), limit(100)),
      (snap) => {
        const items = snap.docs
          .map((d) => normalizeDoc<Employee>(d.data()))
          .sort((a, b) => a.employeeCode.localeCompare(b.employeeCode));
        callbacks.onEmployees?.(items);
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'employees')
    )
  );

  unsubs.push(
    onSnapshot(
      query(collection(db, 'attendance'), where('dateWib', '>=', '2020-01-01'), orderBy('dateWib', 'desc'), limit(300)),
      (snap) => {
        const items = snap.docs
          .map((d) => normalizeDoc<AttendanceRecord>(d.data()))
          .sort((a, b) => b.dateWib.localeCompare(a.dateWib));
        callbacks.onAttendance?.(items);
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'attendance')
    )
  );

  unsubs.push(
    onSnapshot(
      query(collection(db, 'locations'), where('lat', '>=', -90), limit(100)),
      (snap) => {
        callbacks.onLocations?.(snap.docs.map((d) => normalizeDoc<EmployeeLocation>(d.data())));
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'locations')
    )
  );

  unsubs.push(
    onSnapshot(
      query(collection(db, 'trackingHistory'), where('status', 'in', ['active', 'completed', 'interrupted']), limit(200)),
      (snap) => {
        const items = snap.docs
          .map((d) => normalizeDoc<TrackingTrip>(d.data()))
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        callbacks.onTrips?.(items);
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'trackingHistory')
    )
  );

  unsubs.push(
    onSnapshot(
      query(collection(db, 'leaveRequests'), where('status', 'in', ['pending', 'approved', 'rejected']), limit(150)),
      (snap) => {
        const items = snap.docs
          .map((d) => normalizeDoc<LeaveRequest>(d.data()))
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        callbacks.onLeaves?.(items);
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'leaveRequests')
    )
  );

  unsubs.push(
    onSnapshot(
      query(collection(db, 'notifications'), where('targetRole', '==', 'admin'), limit(100)),
      (snap) => {
        const items = snap.docs
          .map((d) => normalizeDoc<AppNotification>(d.data()))
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        callbacks.onNotifications?.(items);
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'notifications')
    )
  );

  unsubs.push(
    onSnapshot(
      query(collection(db, 'monthlyReports'), where('monthKey', '>=', '2020-01'), limit(36)),
      (snap) => {
        const items = snap.docs
          .map((d) => normalizeDoc<MonthlyReport>(d.data()))
          .sort((a, b) => b.monthKey.localeCompare(a.monthKey));
        callbacks.onMonthlyReports?.(items);
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'monthlyReports')
    )
  );

  unsubs.push(
    onSnapshot(
      query(collection(db, 'auditLogs'), where('actorRole', 'in', ['admin', 'employee']), limit(120)),
      (snap) => {
        const items = snap.docs
          .map((d) => normalizeDoc<AuditLog>(d.data()))
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        callbacks.onAuditLogs?.(items);
      },
      (error) => handleFirestoreError(error, OperationType.LIST, 'auditLogs')
    )
  );

  unsubs.push(
    onSnapshot(
      doc(db, 'workSchedules', 'default'),
      (snap) => {
        if (snap.exists()) callbacks.onSchedule?.(normalizeDoc<WorkSchedule>(snap.data()));
      },
      (error) => handleFirestoreError(error, OperationType.GET, 'workSchedules/default')
    )
  );

  unsubs.push(
    onSnapshot(
      doc(db, 'adminSettings', 'default'),
      (snap) => {
        if (snap.exists()) callbacks.onSettings?.(normalizeDoc<AdminSettings>(snap.data()));
      },
      (error) => handleFirestoreError(error, OperationType.GET, 'adminSettings/default')
    )
  );

  return () => {
    for (const u of unsubs) u();
  };
}
