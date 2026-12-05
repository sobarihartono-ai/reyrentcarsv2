import { useEffect, useState } from 'react';
import { AlertTriangle, LogOut, ShieldAlert } from 'lucide-react';
import { AdminDashboard } from './components/AdminDashboard';
import { ConsentModal } from './components/ConsentModal';
import { EmployeePortal } from './components/EmployeePortal';
import { LoginScreen } from './components/LoginScreen';
import { OfflineIndicator } from './components/OfflineIndicator';
import { apiRequest, setStoredSessionToken, type SessionResponse } from './lib/apiClient';
import { subscribeEmployeeRealtime } from './lib/cloudStore';
import './lib/firebase';
import { flushOfflineQueue } from './lib/offlineQueue';
import { DEFAULT_PRIVACY_POLICY } from './lib/seedData';
import type { AdminSettings, Employee, UserProfile, WorkSchedule } from './types/app';

const FALLBACK_SCHEDULE: WorkSchedule = {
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

const FALLBACK_SETTINGS: AdminSettings = {
  id: 'default',
  companyName: 'REY RENT CARS',
  tagline: 'SMART ATTENDANCE – REALTIME EMPLOYEE MONITORING',
  timezone: 'Asia/Jakarta',
  privacyPolicyText: DEFAULT_PRIVACY_POLICY,
  dataRetentionDays: 365,
  allowMockLocation: false,
  requireConsent: true,
};

export default function App() {
  const [quotaExceeded, setQuotaExceeded] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [previewEmployee, setPreviewEmployee] = useState<Employee | null>(null);

  const [schedule, setSchedule] = useState<WorkSchedule>(FALLBACK_SCHEDULE);
  const [settings, setSettings] = useState<AdminSettings>(FALLBACK_SETTINGS);

  // Global listener for Google Maps Platform quota limit
  useEffect(() => {
    const handleQuota = () => setQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', handleQuota);
    return () => window.removeEventListener('gmp-quota-exceeded', handleQuota);
  }, []);

  // Restore session from server on mount
  useEffect(() => {
    let cancelled = false;
    const restoreSession = async () => {
      try {
        const res = await apiRequest<SessionResponse>('/api/auth/session');
        if (!cancelled) {
          setSession(res);
          if (res.schedule) setSchedule(res.schedule);
          if (res.settings) setSettings(res.settings);
        }
      } catch {
        if (!cancelled) setSession(null);
      } finally {
        if (!cancelled) setAuthReady(true);
      }
    };
    restoreSession();
    return () => {
      cancelled = true;
    };
  }, []);

  // Sync employee online/offline presence + cross-device profile/consent realtime updates
  useEffect(() => {
    if (!session || session.role !== 'employee' || !session.employee) return;

    const empId = session.employee.id;
    const uid = session.uid;

    const syncPresence = async (online: boolean) => {
      try {
        await apiRequest('/api/employee/presence', {
          method: 'POST',
          body: JSON.stringify({ isOnline: online }),
        });
      } catch {
        // Non-blocking
      }
    };

    const unsub = subscribeEmployeeRealtime(empId, uid, {
      onUserProfile: (profile) => {
        setSession((prev) => (prev ? { ...prev, userProfile: profile } : prev));
      },
      onEmployee: (emp) => {
        setSession((prev) => (prev ? { ...prev, employee: emp, displayName: emp.fullName } : prev));
      },
      onSchedule: (nextSched) => setSchedule(nextSched),
      onSettings: (nextSet) => setSettings(nextSet),
    });

    const onOnline = () => {
      flushOfflineQueue().catch(() => {});
      syncPresence(true);
    };
    const onOffline = () => syncPresence(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    if (navigator.onLine) {
      flushOfflineQueue().catch(() => {});
    }

    return () => {
      unsub();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [session?.role, session?.uid, session?.employee?.id]);

  const handleLoginSuccess = (nextSession: SessionResponse) => {
    setSession(nextSession);
    if (nextSession.schedule) setSchedule(nextSession.schedule);
    if (nextSession.settings) setSettings(nextSession.settings);
  };

  const handleLogout = async () => {
    setPreviewEmployee(null);
    setStoredSessionToken(null);
    try {
      await apiRequest('/api/auth/logout', { method: 'POST' });
    } catch {
      // Ignore network logout error
    }
    setSession(null);
  };

  const handleAcceptConsent = async () => {
    if (!session || !session.userProfile) return;
    const res = await apiRequest<{ ok: boolean; consentAt: string }>('/api/auth/consent', {
      method: 'POST',
    });
    setSession({
      ...session,
      userProfile: {
        ...session.userProfile,
        consentBiometric: true,
        consentLocation: true,
        consentAt: res.consentAt,
      },
    });
  };

  const renderQuotaBanner = () =>
    quotaExceeded ? (
      <div className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm">
        <span>
          Google Maps Platform quota reached. If you are the app owner, visit{' '}
          <a
            href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
            target="_blank"
            rel="noopener noreferrer"
            className="underline font-semibold text-amber-950 hover:text-amber-800"
          >
            maps developer site
          </a>{' '}
          for instructions to update your account.
        </span>
      </div>
    ) : null;

  if (!authReady) {
    return (
      <>
        {renderQuotaBanner()}
        <div className="min-h-screen bg-[#0B0B0D] text-[#F8F7F4] flex flex-col items-center justify-center p-6 gap-4">
          <img
            src="/assets/aistudio/Gemini_Generated_Image_40b3cq40b3cq40b3_25ba1453.jpg"
            alt="REY RENT CARS"
            referrerPolicy="no-referrer"
            className="h-20 w-36 rounded-2xl object-contain border border-[#D4AF37]/40 bg-black p-2"
          />
          <div className="h-8 w-8 rounded-full border-2 border-[#D4AF37] border-t-transparent animate-spin" />
          <p className="text-xs font-medium text-zinc-400 tracking-wide">
            Memuat Sistem REY RENT CARS...
          </p>
        </div>
        <OfflineIndicator />
      </>
    );
  }

  if (!session) {
    return (
      <>
        {renderQuotaBanner()}
        <LoginScreen onLoginSuccess={handleLoginSuccess} />
        <OfflineIndicator />
      </>
    );
  }

  if (session.role === 'admin') {
    if (previewEmployee) {
      const previewProfile: UserProfile = {
        uid: previewEmployee.linkedUid || `USR-${previewEmployee.id}`,
        email: previewEmployee.email || `${previewEmployee.username}@reyrentcar.local`,
        displayName: previewEmployee.fullName,
        role: 'employee',
        employeeId: previewEmployee.id,
        username: previewEmployee.username,
        consentBiometric: true,
        consentLocation: true,
      };
      return (
        <>
          {renderQuotaBanner()}
          <EmployeePortal
            uid={previewProfile.uid}
            userProfile={previewProfile}
            employee={previewEmployee}
            schedule={schedule}
            settings={settings}
            onLogout={handleLogout}
            isAdminPreview
            onExitPreview={() => setPreviewEmployee(null)}
          />
          <OfflineIndicator />
        </>
      );
    }

    return (
      <>
        {renderQuotaBanner()}
        <AdminDashboard
          adminUid={session.uid}
          adminUsername={session.username}
          adminName={session.displayName}
          schedule={schedule}
          settings={settings}
          onScheduleChange={setSchedule}
          onSettingsChange={setSettings}
          onLogout={handleLogout}
          onPreviewEmployee={(emp) => setPreviewEmployee(emp)}
        />
        <OfflineIndicator />
      </>
    );
  }

  const employee = session.employee;
  if (!employee) {
    return (
      <>
        {renderQuotaBanner()}
        <div className="min-h-screen bg-[#0B0B0D] text-[#F8F7F4] flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-2xl border border-zinc-800 bg-[#121216] p-6 text-center space-y-4">
            <AlertTriangle className="w-10 h-10 text-[#D4AF37] mx-auto" />
            <h2 className="text-base font-bold text-white">Data Pegawai Tidak Ditemukan</h2>
            <p className="text-xs text-zinc-400">
              Akun Anda belum terhubung ke profil pegawai aktif. Silakan hubungi Direktur/Admin REY RENT CARS.
            </p>
            <button
              type="button"
              onClick={handleLogout}
              className="inline-flex items-center gap-2 rounded-xl bg-[#D4AF37] px-5 py-2.5 text-xs font-bold text-[#0B0B0D] cursor-pointer"
            >
              <LogOut className="w-4 h-4" /> Keluar
            </button>
          </div>
        </div>
        <OfflineIndicator />
      </>
    );
  }

  if (employee.status === 'inactive') {
    return (
      <>
        {renderQuotaBanner()}
        <div className="min-h-screen bg-[#0B0B0D] text-[#F8F7F4] flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-2xl border border-red-500/40 bg-[#121216] p-6 text-center space-y-4">
            <ShieldAlert className="w-10 h-10 text-red-400 mx-auto" />
            <h2 className="text-base font-bold text-red-300">Akun Pegawai Nonaktif</h2>
            <p className="text-xs text-zinc-400">
              Status kepegawaian <strong>{employee.fullName}</strong> saat ini dinonaktifkan oleh Direktur/Admin.
            </p>
            <button
              type="button"
              onClick={handleLogout}
              className="inline-flex items-center gap-2 rounded-xl border border-zinc-700 px-5 py-2.5 text-xs font-semibold text-zinc-200 hover:bg-zinc-900 cursor-pointer"
            >
              <LogOut className="w-4 h-4" /> Keluar
            </button>
          </div>
        </div>
        <OfflineIndicator />
      </>
    );
  }

  const requiresConsentModal =
    settings.requireConsent && !session.userProfile?.consentLocation;

  return (
    <>
      {renderQuotaBanner()}
      {requiresConsentModal && (
        <ConsentModal
          employeeName={employee.fullName}
          privacyText={settings.privacyPolicyText}
          onAccept={handleAcceptConsent}
          onLogout={handleLogout}
        />
      )}
      {session.userProfile && (
        <EmployeePortal
          uid={session.uid}
          userProfile={session.userProfile}
          employee={employee}
          schedule={schedule}
          settings={settings}
          onLogout={handleLogout}
          gpsEnabled={!requiresConsentModal}
        />
      )}
      <OfflineIndicator />
    </>
  );
}
