import React, { useState } from 'react';
import {
  AlertCircle,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  ShieldCheck,
  UserCheck,
} from 'lucide-react';
import { apiRequest, setStoredSessionToken, type SessionResponse } from '../lib/apiClient';
import { DEFAULT_PRIVACY_POLICY } from '../lib/seedData';
import { PWAInstallButton } from './PWAInstallButton';

interface LoginScreenProps {
  onLoginSuccess: (session: SessionResponse) => void;
}

export const LoginScreen: React.FC<LoginScreenProps> = ({ onLoginSuccess }) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showPrivacy, setShowPrivacy] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUser = username.trim().toLowerCase();
    if (!cleanUser || !password) {
      setErrorMsg('Masukkan username dan kata sandi Anda.');
      return;
    }

    setLoading(true);
    setErrorMsg(null);

    try {
      const res = await apiRequest<SessionResponse>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: cleanUser, password }),
      });
      if (res.token) {
        setStoredSessionToken(res.token);
      }
      onLoginSuccess(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal masuk ke sistem.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#0B0B0D] text-[#F8F7F4] flex flex-col justify-between p-4 sm:p-8 relative overflow-hidden">
      {/* Subtle architectural radial glow */}
      <div
        className="pointer-events-none absolute -top-40 left-1/2 -translate-x-1/2 h-96 w-[640px] rounded-full opacity-20 blur-3xl"
        style={{ background: 'radial-gradient(circle, #D4AF37 0%, transparent 70%)' }}
      />

      {/* Top utility bar */}
      <div className="relative z-10 mx-auto w-full max-w-5xl flex items-center justify-between gap-4">
        <div className="text-xs font-medium text-zinc-400">
          Zona Waktu Operasional: <span className="text-[#F6E08B] font-mono">WIB (Asia/Jakarta)</span>
        </div>
        <PWAInstallButton />
      </div>

      {/* Main Centered Login Grid */}
      <div className="relative z-10 mx-auto my-8 w-full max-w-4xl grid grid-cols-1 lg:grid-cols-2 gap-8 items-stretch">
        {/* Left Brand Showcase */}
        <div className="rounded-3xl border border-[#D4AF37]/25 bg-[#121216] p-6 sm:p-8 flex flex-col justify-between space-y-6">
          <div className="space-y-5">
            <div className="rounded-2xl overflow-hidden border border-[#D4AF37]/30 bg-[#0B0B0D] p-3">
              <img
                src="/assets/aistudio/Gemini_Generated_Image_40b3cq40b3cq40b3_25ba1453.jpg"
                alt="Logo Resmi REY RENT CARS"
                referrerPolicy="no-referrer"
                className="w-full h-36 sm:h-44 object-contain rounded-xl"
              />
            </div>

            <div className="space-y-2">
              <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">
                REY RENT CARS
              </h1>
              <p className="text-xs sm:text-sm font-semibold tracking-wide text-[#D4AF37]">
                SMART ATTENDANCE – REALTIME EMPLOYEE MONITORING
              </p>
              <p className="text-sm text-zinc-400 leading-relaxed pt-1">
                Sistem manajemen kehadiran pegawai terintegrasi absensi GPS realtime, tracker lokasi otomatis tanpa klik tambahan, pengajuan izin/sakit, dan laporan otomatis.
              </p>
            </div>
          </div>

          <div className="border-t border-zinc-800/80 pt-4 grid grid-cols-3 gap-3 text-center">
            <div className="rounded-xl bg-[#18181D] p-3 border border-zinc-800">
              <div className="text-lg font-bold font-mono text-[#F6E08B]">9</div>
              <div className="text-[11px] text-zinc-400">Pegawai Aktif</div>
            </div>
            <div className="rounded-xl bg-[#18181D] p-3 border border-zinc-800">
              <div className="text-lg font-bold font-mono text-[#F6E08B]">GPS</div>
              <div className="text-[11px] text-zinc-400">Tracker Live</div>
            </div>
            <div className="rounded-xl bg-[#18181D] p-3 border border-zinc-800">
              <div className="text-lg font-bold font-mono text-[#F6E08B]">WIB</div>
              <div className="text-[11px] text-zinc-400">Waktu Server</div>
            </div>
          </div>
        </div>

        {/* Right Authentication Form */}
        <div className="rounded-3xl border border-zinc-800 bg-[#121216] p-6 sm:p-8 flex flex-col justify-between space-y-6">
          <div className="space-y-5">
            <div>
              <h2 className="text-xl font-bold text-white">Masuk ke Sistem</h2>
              <p className="mt-1 text-xs text-zinc-400">
                Gunakan Username & Kata Sandi resmi Direktur/Admin atau Pegawai REY RENT CARS.
              </p>
            </div>

            {errorMsg && (
              <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-3.5 text-xs text-red-300 flex items-start gap-2.5">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-zinc-300">
                  Username
                </label>
                <div className="relative">
                  <UserCheck className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="Contoh: usman, fahmi, rian"
                    autoComplete="username"
                    className="w-full rounded-xl border border-zinc-800 bg-[#18181D] pl-10 pr-4 py-3 text-sm text-white placeholder:text-zinc-500 focus:border-[#D4AF37] focus:outline-none"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-zinc-300">
                  Kata Sandi
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type={showPass ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Masukkan kata sandi"
                    autoComplete="current-password"
                    className="w-full rounded-xl border border-zinc-800 bg-[#18181D] pl-10 pr-11 py-3 text-sm text-white placeholder:text-zinc-500 focus:border-[#D4AF37] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPass((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-white p-1 cursor-pointer"
                    aria-label="Tampilkan atau sembunyikan kata sandi"
                  >
                    {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-[#D4AF37] to-[#B58E24] py-3.5 px-4 text-sm font-bold text-[#0B0B0D] hover:brightness-110 disabled:opacity-50 transition cursor-pointer min-h-[48px]"
              >
                <KeyRound className="w-4 h-4" />
                <span>{loading ? 'Memverifikasi...' : 'Masuk ke Portal'}</span>
              </button>
            </form>

            <div className="rounded-xl border border-zinc-800 bg-[#18181D] p-4 space-y-2 text-xs text-zinc-300">
              <div className="font-semibold text-[#F6E08B] flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4" />
                <span>Hak Akses Terkendali (Tanpa Akun Google)</span>
              </div>
              <p className="text-zinc-400 leading-relaxed">
                Akses Direktur/Admin (<span className="text-zinc-200 font-mono">usman</span>) dan seluruh pegawai menggunakan autentikasi internal terenkripsi. Pegawai dapat mengubah kata sandi awal di menu Profil Saya setelah masuk.
              </p>
            </div>
          </div>

          <div className="border-t border-zinc-800/80 pt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-500">
            <button
              type="button"
              onClick={() => setShowPrivacy(true)}
              className="text-[#D4AF37] hover:underline cursor-pointer"
            >
              Kebijakan Privasi & Keamanan Data
            </button>
            <span>© {new Date().getFullYear()} REY RENT CARS</span>
          </div>
        </div>
      </div>

      {/* Privacy Policy Modal */}
      {showPrivacy && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
          <div className="w-full max-w-lg rounded-2xl border border-[#D4AF37]/35 bg-[#121216] p-6 space-y-4 shadow-2xl">
            <h3 className="text-base font-bold text-[#F6E08B]">
              Kebijakan Privasi & Perlindungan Data REY RENT CARS
            </h3>
            <p className="text-xs sm:text-sm text-zinc-300 leading-relaxed">
              {DEFAULT_PRIVACY_POLICY}
            </p>
            <div className="rounded-xl bg-[#18181D] p-3.5 text-xs text-zinc-400 space-y-1 border border-zinc-800">
              <p>• Absensi masuk dan pulang langsung mengunci koordinat GPS serta waktu server WIB.</p>
              <p>• Tracker lokasi berjalan otomatis sejak absen masuk hingga absen pulang agar Admin dapat memantau posisi realtime.</p>
              <p>• Semua kata sandi dienkripsi dengan algoritma scrypt + salt acak.</p>
            </div>
            <button
              type="button"
              onClick={() => setShowPrivacy(false)}
              className="w-full rounded-xl bg-[#D4AF37] py-2.5 text-sm font-bold text-[#0B0B0D] cursor-pointer"
            >
              Tutup
            </button>
          </div>
        </div>
      )}

      <div className="relative z-10 text-center text-[11px] text-zinc-500">
        Didukung autentikasi internal terenkripsi, waktu server WIB resmi, dan Google Maps Platform.
      </div>
    </div>
  );
};
