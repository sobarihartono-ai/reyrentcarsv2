import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileText,
  KeyRound,
  LogIn,
  LogOut,
  MapPin,
  Navigation,
  Upload,
  X,
} from 'lucide-react';
import { apiRequest, type EmployeeBootstrapData } from '../lib/apiClient';
import { subscribeEmployeeRealtime } from '../lib/cloudStore';
import {
  detectMockLocationHeuristics,
  getCurrentGpsPosition,
  reverseGeocodeViaProxy,
  type GpsPositionResult,
} from '../lib/geolocation';
import { enqueueOfflineSync } from '../lib/offlineQueue';
import {
  formatMinutesToDuration,
  formatWibDate,
  formatWibTime,
  getServerNow,
  syncServerTime,
} from '../lib/timeWib';
import type {
  AdminSettings,
  AppNotification,
  AttendanceRecord,
  Employee,
  LeaveRequest,
  LeaveType,
  TrackingTrip,
  UserProfile,
  WorkSchedule,
} from '../types/app';
import { GoogleMapViewer, type MapMarkerItem } from './GoogleMapViewer';
import { PWAInstallButton } from './PWAInstallButton';

export type EmployeeMenuTab = 'check_in' | 'check_out' | 'leave';

interface EmployeePortalProps {
  uid: string;
  userProfile: UserProfile;
  employee: Employee;
  schedule: WorkSchedule;
  settings: AdminSettings;
  onLogout: () => void;
  isAdminPreview?: boolean;
  onExitPreview?: () => void;
  gpsEnabled?: boolean;
}

const LEAVE_CHOICES: Array<{ value: Extract<LeaveType, 'izin_pribadi' | 'sakit'>; label: string }> = [
  { value: 'izin_pribadi', label: 'Izin' },
  { value: 'sakit', label: 'Sakit' },
];

const LEAVE_LABELS: Record<LeaveType, string> = {
  izin_pribadi: 'Izin',
  sakit: 'Sakit',
  cuti: 'Cuti',
  tidak_masuk: 'Tidak Masuk Kerja',
  keperluan_mendesak: 'Keperluan Mendesak',
};

const DEFAULT_SCHEDULE: WorkSchedule = {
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

export const EmployeePortal: React.FC<EmployeePortalProps> = ({
  uid,
  employee: initialEmployee,
  schedule: initialSchedule = DEFAULT_SCHEDULE,
  onLogout,
  isAdminPreview = false,
  onExitPreview,
  gpsEnabled = true,
}) => {
  const [activeTab, setActiveTab] = useState<EmployeeMenuTab>('check_in');
  const didAutoSelectTabRef = useRef(false);

  const [nowWib, setNowWib] = useState<Date>(() => getServerNow());
  const [employee, setEmployee] = useState<Employee>(initialEmployee);
  const [schedule, setSchedule] = useState<WorkSchedule>(initialSchedule);
  const [attendanceList, setAttendanceList] = useState<AttendanceRecord[]>([]);
  const [trips, setTrips] = useState<TrackingTrip[]>([]);
  const [leaves, setLeaves] = useState<LeaveRequest[]>([]);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);

  const [attendanceBusy, setAttendanceBusy] = useState(false);
  const [gpsRefreshing, setGpsRefreshing] = useState(false);
  const [toastMsg, setToastMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Automatic Background GPS State (No Click Needed)
  const [liveGps, setLiveGps] = useState<(GpsPositionResult & { capturedAtMs: number }) | null>(null);
  const [gpsError, setGpsError] = useState<string | null>(null);
  const latestGpsRef = useRef<(GpsPositionResult & { capturedAtMs: number }) | null>(null);
  const watchIdRef = useRef<number | null>(null);
  const lastPingEpochRef = useRef<number>(0);
  const lastGeoAddressEpochRef = useRef<number>(0);
  const lastGpsAlertEpochRef = useRef<number>(0);
  const activeTripRef = useRef<TrackingTrip | null>(null);
  const todayAttendanceRef = useRef<AttendanceRecord | null>(null);
  const refreshBootstrapRef = useRef<() => Promise<void>>(async () => {});

  // Simplified Leave Form (Izin / Sakit)
  const [leaveType, setLeaveType] = useState<'izin_pribadi' | 'sakit'>('izin_pribadi');
  const [leaveStart, setLeaveStart] = useState(() => formatWibDate(getServerNow()));
  const [leaveEnd, setLeaveEnd] = useState(() => formatWibDate(getServerNow()));
  const [leaveReason, setLeaveReason] = useState('');
  const [attachmentName, setAttachmentName] = useState('');
  const [attachmentType, setAttachmentType] = useState('');
  const [attachmentData, setAttachmentData] = useState('');
  const [submittingLeave, setSubmittingLeave] = useState(false);

  // Password change modal
  const [showPassModal, setShowPassModal] = useState(false);
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [changingPass, setChangingPass] = useState(false);

  const showToast = (type: 'success' | 'error', text: string) => {
    setToastMsg({ type, text });
    setTimeout(() => setToastMsg(null), 5000);
  };

  useEffect(() => {
    setEmployee(initialEmployee);
  }, [initialEmployee]);

  useEffect(() => {
    syncServerTime();
    const interval = setInterval(() => {
      setNowWib(getServerNow());
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  const refreshBootstrap = useCallback(async () => {
    try {
      const qs = isAdminPreview ? `?previewEmployeeId=${encodeURIComponent(initialEmployee.id)}` : '';
      const data = await apiRequest<EmployeeBootstrapData>(`/api/bootstrap${qs}`);
      if (data.employee) setEmployee(data.employee);
      setAttendanceList(data.attendance || []);
      setTrips(data.trackingHistory || []);
      setLeaves(data.leaveRequests || []);
      setNotifications(data.notifications || []);
      if (data.schedule) setSchedule(data.schedule);
    } catch {
      // Keep cached UI state when offline
    }
  }, [initialEmployee.id, isAdminPreview]);

  useEffect(() => {
    refreshBootstrapRef.current = refreshBootstrap;
  }, [refreshBootstrap]);

  useEffect(() => {
    refreshBootstrap();
    const resolvedUid = uid || initialEmployee.linkedUid || '';
    const unsub = subscribeEmployeeRealtime(initialEmployee.id, resolvedUid, {
      onEmployee: (emp) => setEmployee(emp),
      onAttendance: (items) => setAttendanceList(items),
      onTrips: (items) => setTrips(items),
      onLeaves: (items) => setLeaves(items),
      onNotifications: (items) => setNotifications(items),
      onSchedule: (nextSched) => setSchedule(nextSched),
    });

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        syncServerTime();
        refreshBootstrap();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);

    return () => {
      unsub();
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    };
  }, [refreshBootstrap, initialEmployee.id, initialEmployee.linkedUid, uid]);

  const todayDate = formatWibDate(nowWib);
  const todayAttendance = useMemo(
    () => attendanceList.find((a) => a.dateWib === todayDate) || null,
    [attendanceList, todayDate]
  );

  const activeTrip = useMemo(
    () => trips.find((t) => t.status === 'active') || null,
    [trips]
  );

  useEffect(() => {
    todayAttendanceRef.current = todayAttendance;
  }, [todayAttendance]);

  useEffect(() => {
    activeTripRef.current = activeTrip;
  }, [activeTrip]);

  // Automatically switch initial tab to check_out if employee already checked in today and hasn't checked out yet
  useEffect(() => {
    if (didAutoSelectTabRef.current) return;
    if (attendanceList.length > 0 && todayAttendance) {
      didAutoSelectTabRef.current = true;
      if (todayAttendance.checkInTime && !todayAttendance.checkOutTime && !todayAttendance.reClockInApproved) {
        setActiveTab('check_out');
      }
    }
  }, [attendanceList.length, todayAttendance]);

  const liveWorkMinutes = useMemo(() => {
    if (!todayAttendance?.checkInEpoch) return 0;
    if (todayAttendance.checkOutEpoch) return todayAttendance.netWorkMinutes ?? todayAttendance.workMinutes ?? 0;
    return Math.max(0, Math.round((nowWib.getTime() - todayAttendance.checkInEpoch) / 60000));
  }, [todayAttendance, nowWib]);

  const syncGpsPing = useCallback(
    async (
      gpsInput: {
        lat: number;
        lng: number;
        accuracy: number;
        speedKmh: number;
        address?: string;
        mockSuspected: boolean;
        mockReason: string;
      },
      force = false
    ) => {
      const nowMs = Date.now();
      let address = gpsInput.address || latestGpsRef.current?.address || `${gpsInput.lat.toFixed(5)}, ${gpsInput.lng.toFixed(5)}`;

      if (
        !gpsInput.address &&
        (nowMs - lastGeoAddressEpochRef.current > 45000 ||
          !latestGpsRef.current?.address ||
          latestGpsRef.current.address.startsWith('Koordinat '))
      ) {
        lastGeoAddressEpochRef.current = nowMs;
        address = await reverseGeocodeViaProxy(gpsInput.lat, gpsInput.lng);
      }

      const gpsSnap: GpsPositionResult & { capturedAtMs: number } = {
        lat: gpsInput.lat,
        lng: gpsInput.lng,
        accuracy: Math.round(gpsInput.accuracy || 0),
        speed: Math.round(gpsInput.speedKmh || 0),
        address,
        mockSuspected: gpsInput.mockSuspected,
        mockReason: gpsInput.mockReason,
        timestampMs: nowMs,
        capturedAtMs: nowMs,
      };
      latestGpsRef.current = gpsSnap;
      setLiveGps(gpsSnap);
      setGpsError(null);

      if (!force && nowMs - lastPingEpochRef.current < 10000) return;
      lastPingEpochRef.current = nowMs;

      const pingPayload = {
        employeeId: employee.id,
        lat: gpsSnap.lat,
        lng: gpsSnap.lng,
        accuracy: gpsSnap.accuracy,
        speed: gpsSnap.speed,
        address: gpsSnap.address,
        mockSuspected: gpsSnap.mockSuspected,
      };

      const currentActiveTrip = activeTripRef.current;
      if (!navigator.onLine) {
        if (currentActiveTrip) {
          enqueueOfflineSync({
            id: `trip-pt-${currentActiveTrip.id}-${nowMs}`,
            action: 'trip_point',
            endpoint: '/api/tracking/auto-ping',
            payload: pingPayload,
            createdAtIso: new Date().toISOString(),
          });
        }
        return;
      }

      try {
        await apiRequest('/api/tracking/auto-ping', {
          method: 'POST',
          body: JSON.stringify(pingPayload),
        });
        await refreshBootstrapRef.current();
      } catch {
        // Retry automatically on next heartbeat/watch update
      }
    },
    [employee.id]
  );

  // --- AUTOMATIC BACKGROUND GPS TRACKER (STABLE, NO RESTART LOOP) ---
  useEffect(() => {
    if (isAdminPreview || !gpsEnabled) return;
    if (!navigator.geolocation) {
      setGpsError('Perangkat tidak mendukung GPS.');
      return;
    }

    let disposed = false;

    const acquireInitialOrHeartbeat = async (forcePing: boolean) => {
      if (disposed) return;
      try {
        const fresh = await getCurrentGpsPosition();
        if (disposed) return;
        await syncGpsPing(
          {
            lat: fresh.lat,
            lng: fresh.lng,
            accuracy: fresh.accuracy,
            speedKmh: fresh.speed,
            address: fresh.address,
            mockSuspected: fresh.mockSuspected,
            mockReason: fresh.mockReason,
          },
          forcePing
        );
      } catch (err) {
        if (disposed) return;
        const cached = latestGpsRef.current;
        if (cached) {
          await syncGpsPing(
            {
              lat: cached.lat,
              lng: cached.lng,
              accuracy: cached.accuracy,
              speedKmh: cached.speed,
              address: cached.address,
              mockSuspected: cached.mockSuspected,
              mockReason: cached.mockReason,
            },
            forcePing
          );
        } else {
          setGpsError(err instanceof Error ? err.message : 'GPS belum aktif. Aktifkan lokasi perangkat.');
        }
      }
    };

    // Immediate initial GPS lock + ping
    acquireInitialOrHeartbeat(true);

    watchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        if (disposed) return;
        const { latitude, longitude, accuracy, speed } = pos.coords;
        const { mockSuspected, mockReason } = detectMockLocationHeuristics(latitude, longitude, accuracy, speed);
        syncGpsPing(
          {
            lat: latitude,
            lng: longitude,
            accuracy,
            speedKmh: speed ? Math.round(speed * 3.6) : 0,
            mockSuspected,
            mockReason,
          },
          false
        );
      },
      async (err) => {
        if (disposed) return;
        if (err.code === err.PERMISSION_DENIED) {
          setGpsError('Izin GPS ditolak. Aktifkan izin lokasi pada browser/HP Android Anda.');
        } else {
          // Try network/Wi-Fi fallback before declaring error
          try {
            const fallback = await getCurrentGpsPosition();
            if (!disposed) {
              await syncGpsPing(
                {
                  lat: fallback.lat,
                  lng: fallback.lng,
                  accuracy: fallback.accuracy,
                  speedKmh: fallback.speed,
                  address: fallback.address,
                  mockSuspected: fallback.mockSuspected,
                  mockReason: fallback.mockReason,
                },
                false
              );
              return;
            }
          } catch {
            if (!disposed && !latestGpsRef.current) {
              setGpsError(`GPS belum aktif: ${err.message || 'Sinyal GPS tidak tersedia'}`);
            }
          }
        }

        const nowMs = Date.now();
        const attNow = todayAttendanceRef.current;
        if (attNow?.checkInEpoch && !attNow?.checkOutTime && nowMs - lastGpsAlertEpochRef.current > 60000) {
          lastGpsAlertEpochRef.current = nowMs;
          try {
            await apiRequest('/api/notifications/admin-alert', {
              method: 'POST',
              body: JSON.stringify({
                category: 'gps_alert',
                title: 'GPS Pegawai Terputus',
                message: `GPS ${employee.fullName} terputus saat jam kerja (${err.message}).`,
              }),
            });
          } catch {
            // Non-blocking
          }
        }
      },
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 }
    );

    // Heartbeat every 15s so stationary employees continue syncing tracker to Admin
    const heartbeatTimer = window.setInterval(() => {
      if (disposed) return;
      const cached = latestGpsRef.current;
      if (cached && Date.now() - cached.capturedAtMs < 25000) {
        syncGpsPing(
          {
            lat: cached.lat,
            lng: cached.lng,
            accuracy: cached.accuracy,
            speedKmh: cached.speed,
            address: cached.address,
            mockSuspected: cached.mockSuspected,
            mockReason: cached.mockReason,
          },
          true
        );
      } else {
        acquireInitialOrHeartbeat(true);
      }
    }, 15000);

    return () => {
      disposed = true;
      window.clearInterval(heartbeatTimer);
      if (watchIdRef.current !== null && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
    };
  }, [employee.id, employee.fullName, isAdminPreview, gpsEnabled, syncGpsPing]);

  const handleManualGpsRefresh = async () => {
    setGpsRefreshing(true);
    try {
      const fresh = await getCurrentGpsPosition();
      await syncGpsPing(
        {
          lat: fresh.lat,
          lng: fresh.lng,
          accuracy: fresh.accuracy,
          speedKmh: fresh.speed,
          address: fresh.address,
          mockSuspected: fresh.mockSuspected,
          mockReason: fresh.mockReason,
        },
        true
      );
      showToast('success', `GPS berhasil dikunci (±${fresh.accuracy} m).`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gagal mengakses GPS perangkat.';
      setGpsError(msg);
      showToast('error', msg);
    } finally {
      setGpsRefreshing(false);
    }
  };

  const acquireGpsForAttendance = async (): Promise<GpsPositionResult> => {
    const cached = latestGpsRef.current;
    if (cached && Date.now() - cached.capturedAtMs < 60000) {
      const addr =
        cached.address && !cached.address.startsWith('Koordinat ')
          ? cached.address
          : await reverseGeocodeViaProxy(cached.lat, cached.lng);
      return {
        ...cached,
        address: addr,
      };
    }

    try {
      const fresh = await getCurrentGpsPosition();
      const snap = { ...fresh, capturedAtMs: Date.now() };
      latestGpsRef.current = snap;
      setLiveGps(snap);
      setGpsError(null);
      return fresh;
    } catch (err) {
      if (cached) {
        return {
          ...cached,
          address: cached.address || `${cached.lat.toFixed(6)}, ${cached.lng.toFixed(6)}`,
        };
      }
      throw err;
    }
  };

  // --- ONE-TAP ABSEN MASUK (TANPA WAJAH, TRACKER OTOMATIS AKTIF) ---
  const handleCheckIn = async () => {
    if (todayAttendance?.checkInTime && !todayAttendance?.reClockInApproved) {
      showToast('error', 'Anda sudah melakukan absen masuk hari ini.');
      return;
    }

    setAttendanceBusy(true);
    try {
      await syncServerTime();
      const gps = await acquireGpsForAttendance();
      const payload = {
        employeeId: employee.id,
        gps,
      };

      const resp = await apiRequest<{ ok: boolean; timeStr: string }>('/api/attendance/check-in', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      lastPingEpochRef.current = 0;
      await refreshBootstrap();
      // Immediate follow-up tracker ping so Admin sees live status right away
      syncGpsPing(
        {
          lat: gps.lat,
          lng: gps.lng,
          accuracy: gps.accuracy,
          speedKmh: gps.speed,
          address: gps.address,
          mockSuspected: gps.mockSuspected,
          mockReason: gps.mockReason,
        },
        true
      ).catch(() => {});
      setActiveTab('check_out');
      showToast(
        'success',
        `Absen masuk berhasil pukul ${resp.timeStr} WIB. Lokasi & tracker otomatis aktif untuk Admin.`
      );
    } catch (err) {
      if (!navigator.onLine && latestGpsRef.current) {
        enqueueOfflineSync({
          id: `att-in-${employee.id}-${todayDate}`,
          action: 'check_in',
          endpoint: '/api/attendance/check-in',
          payload: { employeeId: employee.id, gps: latestGpsRef.current },
          createdAtIso: new Date().toISOString(),
        });
        showToast('success', 'Mode Offline: Absen masuk disimpan & akan disinkronkan otomatis.');
      } else {
        const msg = err instanceof Error ? err.message : 'Gagal absen masuk. Pastikan izin GPS aktif.';
        setGpsError(msg);
        showToast('error', msg);
      }
    } finally {
      setAttendanceBusy(false);
    }
  };

  // --- ONE-TAP ABSEN PULANG (TANPA WAJAH, OTOMATIS TUTUP TRACKER) ---
  const handleCheckOut = async () => {
    if (!todayAttendance || !todayAttendance.checkInEpoch) {
      showToast('error', 'Anda belum melakukan absen masuk hari ini.');
      return;
    }
    if (todayAttendance.checkOutTime && !todayAttendance.reClockInApproved) {
      showToast('error', 'Anda sudah melakukan absen pulang hari ini.');
      return;
    }

    setAttendanceBusy(true);
    try {
      await syncServerTime();
      const gps = await acquireGpsForAttendance();
      const payload = {
        employeeId: employee.id,
        gps,
      };

      const resp = await apiRequest<{ ok: boolean; timeStr: string }>('/api/attendance/check-out', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      await refreshBootstrap();
      showToast('success', `Absen pulang berhasil pukul ${resp.timeStr} WIB.`);
    } catch (err) {
      if (!navigator.onLine && latestGpsRef.current) {
        enqueueOfflineSync({
          id: `att-out-${employee.id}-${todayDate}`,
          action: 'check_out',
          endpoint: '/api/attendance/check-out',
          payload: { employeeId: employee.id, gps: latestGpsRef.current },
          createdAtIso: new Date().toISOString(),
        });
        showToast('success', 'Mode Offline: Absen pulang tersimpan & siap disinkronkan.');
      } else {
        const msg = err instanceof Error ? err.message : 'Gagal absen pulang. Pastikan izin GPS aktif.';
        showToast('error', msg);
      }
    } finally {
      setAttendanceBusy(false);
    }
  };

  // --- PENGAJUAN IZIN / SAKIT ---
  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 480 * 1024) {
      showToast('error', 'Ukuran file maksimal 480 KB.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      setAttachmentName(file.name);
      setAttachmentType(file.type || 'application/octet-stream');
      setAttachmentData(result);
    };
    reader.readAsDataURL(file);
  };

  const handleSubmitLeave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (leaveReason.trim().length < 3) {
      showToast('error', 'Tuliskan alasan atau keterangan minimal 3 karakter.');
      return;
    }

    setSubmittingLeave(true);
    try {
      await apiRequest('/api/leave-requests', {
        method: 'POST',
        body: JSON.stringify({
          employeeId: employee.id,
          type: leaveType,
          startDate: leaveStart,
          endDate: leaveEnd,
          reason: leaveReason.trim(),
          attachmentName,
          attachmentType,
          attachmentData,
        }),
      });
      await refreshBootstrap();
      setLeaveReason('');
      setAttachmentName('');
      setAttachmentType('');
      setAttachmentData('');
      showToast('success', `Pengajuan ${leaveType === 'sakit' ? 'Sakit' : 'Izin'} berhasil dikirim ke Admin.`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Gagal mengirim pengajuan.');
    } finally {
      setSubmittingLeave(false);
    }
  };

  // --- CHANGE PASSWORD ---
  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.length < 6) {
      showToast('error', 'Kata sandi baru minimal 6 karakter.');
      return;
    }
    if (newPassword !== confirmPassword) {
      showToast('error', 'Konfirmasi kata sandi tidak cocok.');
      return;
    }

    setChangingPass(true);
    try {
      await apiRequest('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ oldPassword, newPassword }),
      });
      setOldPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setShowPassModal(false);
      showToast('success', 'Kata sandi berhasil diperbarui.');
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Gagal mengubah kata sandi.');
    } finally {
      setChangingPass(false);
    }
  };

  // Simplified 3-menu navigation for Employees
  const navItems: Array<{ id: EmployeeMenuTab; label: string; shortLabel: string; icon: React.ReactNode }> = [
    { id: 'check_in', label: 'Absen Masuk', shortLabel: 'Absen Masuk', icon: <LogIn className="w-5 h-5" /> },
    { id: 'check_out', label: 'Absen Pulang', shortLabel: 'Absen Pulang', icon: <LogOut className="w-5 h-5" /> },
    { id: 'leave', label: 'Izin / Sakit', shortLabel: 'Izin / Sakit', icon: <FileText className="w-5 h-5" /> },
  ];

  const liveMapMarkers: MapMarkerItem[] = useMemo(() => {
    const m: MapMarkerItem[] = [];
    if (todayAttendance?.checkInLat && todayAttendance?.checkInLng) {
      m.push({
        id: 'att-in',
        title: `Masuk · ${todayAttendance.checkInTime}`,
        subtitle: employee.fullName,
        lat: todayAttendance.checkInLat,
        lng: todayAttendance.checkInLng,
        address: todayAttendance.checkInAddress,
        accuracy: todayAttendance.checkInAccuracy,
        badgeType: 'start',
      });
    }
    if (liveGps) {
      m.push({
        id: 'live-curr',
        title: `${employee.fullName} (Lokasi Saat Ini)`,
        subtitle: activeTrip ? `Tracker Otomatis · ${activeTrip.distanceKm} km` : 'GPS Realtime Aktif',
        lat: liveGps.lat,
        lng: liveGps.lng,
        address: liveGps.address,
        accuracy: liveGps.accuracy,
        isTracking: Boolean(activeTrip),
        badgeType: 'employee',
      });
    }
    if (todayAttendance?.checkOutLat && todayAttendance?.checkOutLng) {
      m.push({
        id: 'att-out',
        title: `Pulang · ${todayAttendance.checkOutTime}`,
        subtitle: employee.fullName,
        lat: todayAttendance.checkOutLat,
        lng: todayAttendance.checkOutLng,
        address: todayAttendance.checkOutAddress,
        accuracy: todayAttendance.checkOutAccuracy,
        badgeType: 'end',
      });
    }
    return m;
  }, [todayAttendance, liveGps, activeTrip, employee.fullName]);

  const canCheckIn = !todayAttendance?.checkInTime || Boolean(todayAttendance?.reClockInApproved);
  const canCheckOut =
    Boolean(todayAttendance?.checkInTime) &&
    (!todayAttendance?.checkOutTime || Boolean(todayAttendance?.reClockInApproved));

  return (
    <div className="min-h-screen bg-[#0B0B0D] text-[#F8F7F4] flex flex-col lg:flex-row">
      {/* Desktop Sidebar (3 Simple Menus Only) */}
      <aside className="hidden lg:flex lg:w-64 lg:flex-col lg:fixed lg:inset-y-0 border-r border-zinc-800/80 bg-[#101014] p-4 justify-between">
        <div className="space-y-6">
          <div className="flex items-center gap-3 px-2">
            <img
              src="/assets/aistudio/Gemini_Generated_Image_40b3cq40b3cq40b3_25ba1453.jpg"
              alt="REY RENT CARS"
              referrerPolicy="no-referrer"
              className="h-10 w-16 rounded-lg object-contain border border-[#D4AF37]/40 bg-black p-0.5"
            />
            <div className="min-w-0">
              <div className="text-sm font-extrabold text-[#F6E08B] truncate">REY RENT CARS</div>
              <div className="text-[11px] text-zinc-400 truncate">{employee.fullName}</div>
            </div>
          </div>

          <nav className="space-y-1.5">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center gap-3 rounded-xl px-4 py-3 text-xs font-bold transition cursor-pointer ${
                  activeTab === item.id
                    ? 'bg-[#D4AF37] text-[#0B0B0D]'
                    : 'text-zinc-300 hover:bg-zinc-900 hover:text-white'
                }`}
              >
                {item.icon}
                <span className="truncate">{item.label}</span>
              </button>
            ))}
          </nav>
        </div>

        <div className="space-y-2 border-t border-zinc-800 pt-4">
          {isAdminPreview && onExitPreview && (
            <button
              type="button"
              onClick={onExitPreview}
              className="w-full rounded-xl border border-[#D4AF37]/40 bg-[#D4AF37]/10 py-2.5 text-xs font-semibold text-[#F6E08B] hover:bg-[#D4AF37]/20 cursor-pointer"
            >
              Kembali ke Mode Direktur
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowPassModal(true)}
            className="w-full flex items-center justify-center gap-2 rounded-xl border border-zinc-800 py-2.5 text-xs font-semibold text-zinc-300 hover:bg-zinc-900 cursor-pointer"
          >
            <KeyRound className="w-4 h-4" />
            <span>Ubah Kata Sandi</span>
          </button>
          <button
            type="button"
            onClick={onLogout}
            className="w-full flex items-center justify-center gap-2 rounded-xl border border-zinc-800 py-2.5 text-xs font-semibold text-zinc-300 hover:bg-red-500/10 hover:text-red-300 hover:border-red-500/30 transition cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
            <span>Keluar</span>
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 lg:pl-64 flex flex-col min-h-screen pb-24 lg:pb-8">
        {/* Compact Mobile & Desktop Top Bar */}
        <header className="sticky top-0 z-30 border-b border-zinc-800/80 bg-[#0B0B0D]/90 backdrop-blur-md px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <img
              src="/assets/aistudio/Gemini_Generated_Image_40b3cq40b3cq40b3_25ba1453.jpg"
              alt="REY RENT CARS"
              referrerPolicy="no-referrer"
              className="lg:hidden h-9 w-14 rounded-lg object-contain border border-[#D4AF37]/40 bg-black p-0.5 shrink-0"
            />
            <div className="min-w-0">
              <div className="text-sm font-bold text-white truncate">{employee.fullName}</div>
              <div className="text-[11px] font-mono text-[#D4AF37] truncate">
                {formatWibTime(nowWib)} WIB · {employee.position}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {isAdminPreview && onExitPreview && (
              <button
                type="button"
                onClick={onExitPreview}
                className="lg:hidden rounded-lg border border-[#D4AF37]/40 bg-[#D4AF37]/15 px-2.5 py-1.5 text-[11px] font-bold text-[#F6E08B] cursor-pointer"
              >
                Mode Direktur
              </button>
            )}
            <PWAInstallButton compact />
            <button
              type="button"
              onClick={() => setShowPassModal(true)}
              className="lg:hidden rounded-xl border border-zinc-800 bg-[#141418] p-2 text-zinc-300 hover:text-[#F6E08B] cursor-pointer"
              title="Ubah Kata Sandi"
              aria-label="Ubah Kata Sandi"
            >
              <KeyRound className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onLogout}
              className="lg:hidden rounded-xl border border-zinc-800 bg-[#141418] p-2 text-zinc-300 hover:text-red-300 cursor-pointer"
              title="Keluar"
              aria-label="Keluar"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </header>

        {/* Auto-GPS Tracker Indicator Strip */}
        <div
          className={`px-4 py-2 text-xs font-semibold flex flex-wrap items-center justify-between gap-2 ${
            gpsError
              ? 'bg-red-950/70 text-red-200 border-b border-red-500/30'
              : activeTrip
              ? 'bg-[#D4AF37] text-[#0B0B0D]'
              : 'bg-[#15151A] text-zinc-300 border-b border-zinc-800/80'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {gpsError ? (
              <>
                <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
                <span className="truncate">{gpsError}</span>
              </>
            ) : (
              <>
                <Navigation className={`w-4 h-4 shrink-0 ${activeTrip ? 'text-[#0B0B0D]' : 'text-emerald-400'}`} />
                <span className="truncate">
                  {activeTrip
                    ? `Tracker Lokasi Otomatis Aktif · ${activeTrip.distanceKm} km (${activeTrip.pointsCount} titik dikirim ke Admin)`
                    : liveGps
                    ? `GPS Siap (±${liveGps.accuracy} m) · Tracker langsung aktif saat Absen Masuk`
                    : 'Mengunci posisi GPS otomatis...'}
                </span>
              </>
            )}
          </div>
          <span className="font-mono text-[11px] shrink-0">
            Jadwal {schedule.startTime}–{schedule.endTime} WIB
          </span>
        </div>

        {toastMsg && (
          <div className="px-4 pt-4">
            <div
              className={`rounded-xl border p-3.5 text-xs font-medium flex items-center justify-between gap-3 ${
                toastMsg.type === 'success'
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                  : 'border-red-500/40 bg-red-500/10 text-red-200'
              }`}
            >
              <span>{toastMsg.text}</span>
              <button type="button" onClick={() => setToastMsg(null)} className="cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        <main className="flex-1 p-4 sm:p-6 max-w-4xl w-full mx-auto space-y-5">
          {/* Compact Today Summary Cards (Always visible above check-in / check-out) */}
          {activeTab !== 'leave' && (
            <div className="grid grid-cols-3 gap-2.5 sm:gap-3.5">
              <div className="rounded-2xl border border-zinc-800 bg-[#121216] p-3.5">
                <div className="text-[11px] text-zinc-400">Masuk</div>
                <div className="mt-1 text-base font-bold font-mono text-[#F6E08B]">
                  {todayAttendance?.checkInTime?.slice(0, 5) || '--:--'}
                </div>
              </div>
              <div className="rounded-2xl border border-zinc-800 bg-[#121216] p-3.5">
                <div className="text-[11px] text-zinc-400">Pulang</div>
                <div className="mt-1 text-base font-bold font-mono text-white">
                  {todayAttendance?.checkOutTime?.slice(0, 5) || '--:--'}
                </div>
              </div>
              <div className="rounded-2xl border border-zinc-800 bg-[#121216] p-3.5">
                <div className="text-[11px] text-zinc-400">Durasi</div>
                <div className="mt-1 text-sm sm:text-base font-bold font-mono text-emerald-300 truncate">
                  {todayAttendance?.checkInEpoch ? formatMinutesToDuration(liveWorkMinutes) : '-'}
                </div>
              </div>
            </div>
          )}

          {/* 1. ABSEN MASUK */}
          {activeTab === 'check_in' && (
            <div className="space-y-5">
              <div className="rounded-2xl border border-[#D4AF37]/35 bg-gradient-to-br from-[#16161C] to-[#101014] p-5 sm:p-6 space-y-4">
                <div className="space-y-1">
                  <div className="text-xs font-semibold text-[#D4AF37]">ABSENSI GPS OTOMATIS</div>
                  <h2 className="text-xl font-extrabold text-white">Absen Masuk Kerja</h2>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Cukup tekan 1 tombol di bawah. Waktu masuk, titik lokasi, dan pelacakan otomatis akan langsung terkirim ke Admin tanpa verifikasi wajah.
                  </p>
                </div>

                <div className="rounded-xl border border-zinc-800 bg-[#18181D] p-3.5 text-xs space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-[#F6E08B]">
                      <MapPin className="w-3.5 h-3.5" />
                      <span>Lokasi Terdeteksi Otomatis</span>
                    </div>
                    <button
                      type="button"
                      onClick={handleManualGpsRefresh}
                      disabled={gpsRefreshing}
                      className="rounded-lg border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-2.5 py-1 text-[11px] font-bold text-[#F6E08B] hover:bg-[#D4AF37]/20 disabled:opacity-50 cursor-pointer"
                    >
                      {gpsRefreshing ? 'Mengunci...' : 'Perbarui GPS'}
                    </button>
                  </div>
                  <p className="text-zinc-300">
                    {liveGps?.address || (gpsError ? gpsError : 'Mendeteksi lokasi GPS perangkat...')}
                  </p>
                  {liveGps && (
                    <div className="font-mono text-[11px] text-zinc-500">
                      {liveGps.lat.toFixed(6)}, {liveGps.lng.toFixed(6)} · Akurasi ±{liveGps.accuracy} m
                    </div>
                  )}
                </div>

                {canCheckIn ? (
                  <button
                    type="button"
                    onClick={handleCheckIn}
                    disabled={attendanceBusy}
                    className="w-full flex items-center justify-center gap-2.5 rounded-xl bg-gradient-to-r from-[#D4AF37] to-[#B58E24] py-4 px-5 text-sm font-extrabold text-[#0B0B0D] hover:brightness-110 disabled:opacity-50 cursor-pointer min-h-[54px] shadow-lg"
                  >
                    <LogIn className="w-5 h-5" />
                    <span>{attendanceBusy ? 'Mencatat Lokasi & Absen...' : 'ABSEN MASUK SEKARANG'}</span>
                  </button>
                ) : (
                  <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4 flex items-center justify-between gap-3 text-xs">
                    <div className="flex items-center gap-2.5 text-emerald-200">
                      <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                      <div>
                        <div className="font-bold">Sudah Absen Masuk ({todayAttendance?.checkInTime} WIB)</div>
                        <div className="text-emerald-300/80">{todayAttendance?.checkInAddress || '-'}</div>
                      </div>
                    </div>
                    {canCheckOut && (
                      <button
                        type="button"
                        onClick={() => setActiveTab('check_out')}
                        className="rounded-lg bg-white px-3 py-2 font-bold text-[#0B0B0D] shrink-0 cursor-pointer"
                      >
                        Ke Absen Pulang
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div className="rounded-2xl border border-zinc-800 bg-[#121216] p-4 space-y-3">
                <h3 className="text-sm font-bold text-[#F6E08B]">Peta Lokasi & Tracker Realtime</h3>
                <GoogleMapViewer
                  markers={liveMapMarkers}
                  routePoints={activeTrip?.points || []}
                  heightClass="h-[290px]"
                />
              </div>
            </div>
          )}

          {/* 2. ABSEN PULANG */}
          {activeTab === 'check_out' && (
            <div className="space-y-5">
              <div className="rounded-2xl border border-zinc-700/80 bg-gradient-to-br from-[#16161C] to-[#101014] p-5 sm:p-6 space-y-4">
                <div className="space-y-1">
                  <div className="text-xs font-semibold text-[#D4AF37]">SELESAI TUGAS HARIAN</div>
                  <h2 className="text-xl font-extrabold text-white">Absen Pulang Kerja</h2>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Tekan 1 tombol saat jam kerja selesai. Lokasi pulang tercatat dan tracker otomatis berhenti setelah Anda absen pulang.
                  </p>
                </div>

                {todayAttendance?.checkInEpoch && !todayAttendance?.checkOutTime && (
                  <div className="rounded-xl border border-[#D4AF37]/30 bg-[#D4AF37]/10 p-3.5 flex items-center justify-between gap-3 text-xs">
                    <div className="flex items-center gap-2 text-[#F6E08B]">
                      <Clock className="w-4 h-4 shrink-0" />
                      <span>Durasi kerja berjalan:</span>
                    </div>
                    <span className="font-mono font-extrabold text-white text-sm">
                      {formatMinutesToDuration(liveWorkMinutes)}
                    </span>
                  </div>
                )}

                <div className="rounded-xl border border-zinc-800 bg-[#18181D] p-3.5 text-xs space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-semibold text-[#F6E08B]">
                      <MapPin className="w-3.5 h-3.5" />
                      <span>Lokasi Pulang Terdeteksi</span>
                    </div>
                    <button
                      type="button"
                      onClick={handleManualGpsRefresh}
                      disabled={gpsRefreshing}
                      className="rounded-lg border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-2.5 py-1 text-[11px] font-bold text-[#F6E08B] hover:bg-[#D4AF37]/20 disabled:opacity-50 cursor-pointer"
                    >
                      {gpsRefreshing ? 'Mengunci...' : 'Perbarui GPS'}
                    </button>
                  </div>
                  <p className="text-zinc-300">
                    {liveGps?.address || (gpsError ? gpsError : 'Mendeteksi lokasi GPS perangkat...')}
                  </p>
                  {liveGps && (
                    <div className="font-mono text-[11px] text-zinc-500">
                      {liveGps.lat.toFixed(6)}, {liveGps.lng.toFixed(6)} · Akurasi ±{liveGps.accuracy} m
                    </div>
                  )}
                </div>

                {!todayAttendance?.checkInTime ? (
                  <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 flex items-center justify-between gap-3 text-xs text-amber-200">
                    <span>Anda belum melakukan absen masuk hari ini.</span>
                    <button
                      type="button"
                      onClick={() => setActiveTab('check_in')}
                      className="rounded-lg bg-[#D4AF37] px-3 py-2 font-bold text-[#0B0B0D] shrink-0 cursor-pointer"
                    >
                      Absen Masuk
                    </button>
                  </div>
                ) : canCheckOut ? (
                  <button
                    type="button"
                    onClick={handleCheckOut}
                    disabled={attendanceBusy}
                    className="w-full flex items-center justify-center gap-2.5 rounded-xl bg-white py-4 px-5 text-sm font-extrabold text-[#0B0B0D] hover:bg-zinc-100 disabled:opacity-50 cursor-pointer min-h-[54px] shadow-lg"
                  >
                    <LogOut className="w-5 h-5" />
                    <span>{attendanceBusy ? 'Mencatat Lokasi & Pulang...' : 'ABSEN PULANG SEKARANG'}</span>
                  </button>
                ) : (
                  <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-4 flex items-center gap-3 text-xs text-emerald-200">
                    <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                    <div>
                      <div className="font-bold">Absensi Hari Ini Selesai ({todayAttendance.checkOutTime} WIB)</div>
                      <div className="text-emerald-300/80">
                        Total kerja bersih: {formatMinutesToDuration(todayAttendance.netWorkMinutes ?? todayAttendance.workMinutes)}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <div className="rounded-2xl border border-zinc-800 bg-[#121216] p-4 space-y-3">
                <h3 className="text-sm font-bold text-[#F6E08B]">Peta Lokasi & Jalur Otomatis Hari Ini</h3>
                <GoogleMapViewer
                  markers={liveMapMarkers}
                  routePoints={activeTrip?.points || []}
                  heightClass="h-[290px]"
                />
              </div>
            </div>
          )}

          {/* 3. PENGAJUAN IZIN / SAKIT */}
          {activeTab === 'leave' && (
            <div className="space-y-5">
              <form
                onSubmit={handleSubmitLeave}
                className="rounded-2xl border border-zinc-800 bg-[#121216] p-5 space-y-4"
              >
                <h2 className="text-lg font-bold text-[#F6E08B]">Pengajuan Izin atau Sakit</h2>

                {/* Simple 2-Button Toggle: Izin vs Sakit */}
                <div className="grid grid-cols-2 gap-3">
                  {LEAVE_CHOICES.map((c) => (
                    <button
                      key={c.value}
                      type="button"
                      onClick={() => setLeaveType(c.value)}
                      className={`rounded-xl py-3 px-4 text-sm font-bold border transition cursor-pointer ${
                        leaveType === c.value
                          ? 'border-[#D4AF37] bg-[#D4AF37]/20 text-[#F6E08B]'
                          : 'border-zinc-800 bg-[#18181D] text-zinc-400 hover:text-white'
                      }`}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-zinc-300 mb-1">Tanggal Mulai</label>
                    <input
                      type="date"
                      value={leaveStart}
                      onChange={(e) => setLeaveStart(e.target.value)}
                      className="w-full rounded-xl border border-zinc-800 bg-[#18181D] px-4 py-2.5 text-sm text-white focus:border-[#D4AF37] focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-zinc-300 mb-1">Tanggal Selesai</label>
                    <input
                      type="date"
                      value={leaveEnd}
                      onChange={(e) => setLeaveEnd(e.target.value)}
                      className="w-full rounded-xl border border-zinc-800 bg-[#18181D] px-4 py-2.5 text-sm text-white focus:border-[#D4AF37] focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs text-zinc-300 mb-1">Alasan / Keterangan</label>
                  <textarea
                    rows={3}
                    value={leaveReason}
                    onChange={(e) => setLeaveReason(e.target.value)}
                    placeholder={
                      leaveType === 'sakit'
                        ? 'Contoh: Demam dan istirahat sesuai saran dokter...'
                        : 'Contoh: Keperluan keluarga mendesak...'
                    }
                    className="w-full rounded-xl border border-zinc-800 bg-[#18181D] px-4 py-2.5 text-sm text-white placeholder:text-zinc-500 focus:border-[#D4AF37] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs text-zinc-300 mb-1.5">
                    Unggah Foto Bukti / Surat Dokter (Opsional, maks. 480 KB)
                  </label>
                  <label className="flex items-center gap-3 rounded-xl border border-dashed border-zinc-700 bg-[#18181D] p-3.5 text-xs text-zinc-300 cursor-pointer hover:border-[#D4AF37]">
                    <Upload className="w-4 h-4 text-[#D4AF37]" />
                    <span>{attachmentName || 'Pilih file foto atau PDF...'}</span>
                    <input
                      type="file"
                      accept="image/*,application/pdf"
                      onChange={handleFileChange}
                      className="hidden"
                    />
                  </label>
                </div>

                <button
                  type="submit"
                  disabled={submittingLeave}
                  className="w-full rounded-xl bg-gradient-to-r from-[#D4AF37] to-[#B58E24] px-6 py-3.5 text-sm font-bold text-[#0B0B0D] disabled:opacity-50 cursor-pointer min-h-[48px]"
                >
                  {submittingLeave
                    ? 'Mengirim...'
                    : `KIRIM PENGAJUAN ${leaveType === 'sakit' ? 'SAKIT' : 'IZIN'}`}
                </button>
              </form>

              <div className="rounded-2xl border border-zinc-800 bg-[#121216] p-5 space-y-3">
                <h3 className="text-sm font-bold text-[#F6E08B]">Status Pengajuan Izin / Sakit</h3>
                {leaves.length === 0 ? (
                  <p className="text-xs text-zinc-400">Belum ada pengajuan izin atau sakit.</p>
                ) : (
                  <div className="space-y-2.5">
                    {leaves.map((lv) => (
                      <div key={lv.id} className="rounded-xl border border-zinc-800 bg-[#18181D] p-3.5 text-xs space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-white">{LEAVE_LABELS[lv.type]}</span>
                          <span
                            className={`font-semibold uppercase ${
                              lv.status === 'approved'
                                ? 'text-emerald-400'
                                : lv.status === 'rejected'
                                ? 'text-red-400'
                                : 'text-amber-300'
                            }`}
                          >
                            {lv.status === 'approved'
                              ? 'Disetujui'
                              : lv.status === 'rejected'
                              ? 'Ditolak'
                              : 'Menunggu Persetujuan'}
                          </span>
                        </div>
                        <div className="font-mono text-zinc-400">
                          {lv.startDate} s/d {lv.endDate}
                        </div>
                        <p className="text-zinc-300">{lv.reason}</p>
                        {lv.adminNote && (
                          <div className="text-zinc-200 bg-black/40 rounded-lg p-2 border border-zinc-800">
                            Catatan Admin: {lv.adminNote}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {notifications.length > 0 && (
                <div className="rounded-2xl border border-zinc-800 bg-[#121216] p-5 space-y-2.5">
                  <h3 className="text-sm font-bold text-[#F6E08B]">Pemberitahuan Admin</h3>
                  {notifications.slice(0, 4).map((n) => (
                    <div key={n.id} className="rounded-xl bg-[#18181D] border border-zinc-800 p-3 text-xs">
                      <div className="font-semibold text-white">{n.title}</div>
                      <div className="text-zinc-400 mt-0.5">{n.message}</div>
                      <div className="text-[10px] font-mono text-zinc-500 mt-1">{n.createdAtWib}</div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </main>
      </div>

      {/* Mobile Bottom Navigation Bar: ONLY 3 Simple Actions */}
      <nav className="lg:hidden fixed bottom-0 left-0 right-0 z-40 border-t border-zinc-800 bg-[#101014]/95 backdrop-blur-md grid grid-cols-3 h-16 pb-safe">
        {navItems.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setActiveTab(item.id)}
            className={`flex flex-col items-center justify-center gap-1 text-[11px] font-bold cursor-pointer ${
              activeTab === item.id ? 'text-[#D4AF37]' : 'text-zinc-400'
            }`}
          >
            {item.icon}
            <span>{item.shortLabel}</span>
          </button>
        ))}
      </nav>

      {/* Change Password Modal */}
      {showPassModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <form
            onSubmit={handleChangePassword}
            className="w-full max-w-md rounded-2xl border border-[#D4AF37]/35 bg-[#121216] p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-[#F6E08B] flex items-center gap-2">
                <KeyRound className="w-4 h-4" />
                <span>Ubah Kata Sandi Pegawai</span>
              </h3>
              <button
                type="button"
                onClick={() => setShowPassModal(false)}
                className="p-1.5 text-zinc-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-3">
              <input
                type="password"
                value={oldPassword}
                onChange={(e) => setOldPassword(e.target.value)}
                placeholder="Kata sandi lama"
                className="w-full rounded-xl border border-zinc-800 bg-[#18181D] px-3.5 py-2.5 text-sm text-white"
              />
              <input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Kata sandi baru (min. 6 karakter)"
                className="w-full rounded-xl border border-zinc-800 bg-[#18181D] px-3.5 py-2.5 text-sm text-white"
              />
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Konfirmasi kata sandi baru"
                className="w-full rounded-xl border border-zinc-800 bg-[#18181D] px-3.5 py-2.5 text-sm text-white"
              />
            </div>
            <button
              type="submit"
              disabled={changingPass}
              className="w-full rounded-xl bg-[#D4AF37] py-3 text-sm font-bold text-[#0B0B0D] cursor-pointer"
            >
              {changingPass ? 'Menyimpan...' : 'Simpan Kata Sandi Baru'}
            </button>
          </form>
        </div>
      )}
    </div>
  );
};
