import React, { useState } from 'react';
import { Eye, EyeOff, Lock, Video } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import type { RoomSummary } from '../types';

interface AuthPortalProps {
  onAuthenticatedRoom?: (room: RoomSummary) => void;
}

function extractCode(input: string): string {
  const trimmed = input.trim();
  // Support pasting a full invite URL like https://.../join/VM-XXXX-XXXX or ?code=VM-XXXX-XXXX
  const match = trimmed.match(/VM[- ]?[A-Z0-9]{4}[- ]?[A-Z0-9]{4}/i);
  if (match) return match[0].toUpperCase();
  return trimmed;
}

export function AuthPortal({ onAuthenticatedRoom }: AuthPortalProps) {
  const { login, register, redeemCode, demoMode, allowSignup } = useAuth();
  const [mode, setMode] = useState<'signin' | 'join' | 'signup'>('signin');

  // Host Sign In / Sign Up
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // Client manual link/code paste (no email/password!)
  const [inviteInput, setInviteInput] = useState('');
  const [guestName, setGuestName] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await login(email, password);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await register({ name: fullName, email, password, role: 'host' });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create host account.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleJoinWithLink = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const code = extractCode(inviteInput);
      const { room } = await redeemCode({ code, displayName: guestName });
      onAuthenticatedRoom?.(room);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid or expired meeting link.');
    } finally {
      setSubmitting(false);
    }
  };

  const quickHostDemo = async () => {
    setError(null);
    setSubmitting(true);
    try {
      await login('host@vaultmeet.local', 'HostSecure!2026');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#0f1117] flex flex-col items-center justify-center p-5">
      <div className="w-full max-w-[400px] space-y-6">
        {/* Clean Centered Logo */}
        <div className="text-center space-y-2">
          <div className="mx-auto w-12 h-12 rounded-2xl bg-[#2d8cff] flex items-center justify-center shadow-lg shadow-[#2d8cff]/25">
            <Video className="w-6 h-6 text-white" />
          </div>
          <h1 className="text-2xl font-semibold text-white tracking-tight">VaultMeet</h1>
          <p className="text-xs text-slate-400 flex items-center justify-center gap-1.5">
            <Lock className="w-3.5 h-3.5 text-emerald-400" />
            <span>Private browser meetings — no download needed</span>
          </p>
        </div>

        {/* Classic Centered Card */}
        <div className="rounded-2xl bg-[#181b24] border border-white/[0.08] shadow-2xl overflow-hidden">
          <div className="grid grid-cols-2 border-b border-white/[0.08] bg-[#13161e]">
            <button
              type="button"
              onClick={() => {
                setMode('signin');
                setError(null);
              }}
              className={`py-3 text-sm font-medium transition cursor-pointer border-b-2 ${
                mode === 'signin' || mode === 'signup'
                  ? 'border-[#2d8cff] text-white'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              Host Sign In
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('join');
                setError(null);
              }}
              className={`py-3 text-sm font-medium transition cursor-pointer border-b-2 ${
                mode === 'join'
                  ? 'border-[#2d8cff] text-white'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              Join Meeting
            </button>
          </div>

          <div className="p-6">
            {error && (
              <div className="mb-4 p-3 rounded-xl bg-red-500/10 border border-red-500/25 text-red-300 text-xs leading-relaxed">
                {error}
              </div>
            )}

            {/* HOST SIGN IN */}
            {mode === 'signin' && (
              <form onSubmit={handleSignIn} className="space-y-4">
                <div className="space-y-1.5">
                  <label htmlFor="signin-email" className="block text-xs font-medium text-slate-300">
                    Email
                  </label>
                  <input
                    id="signin-email"
                    type="email"
                    inputMode="email"
                    required
                    autoComplete="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="host@company.com"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[#0f1117] border border-white/10 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-[#2d8cff]"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="signin-password" className="block text-xs font-medium text-slate-300">
                    Password
                  </label>
                  <div className="relative">
                    <input
                      id="signin-password"
                      type={showPassword ? 'text' : 'password'}
                      required
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter password"
                      className="w-full px-3.5 py-2.5 pr-10 rounded-xl bg-[#0f1117] border border-white/10 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-[#2d8cff]"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label="Toggle password visibility"
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200 cursor-pointer"
                    >
                      {showPassword ? (
                        <EyeOff className="w-4 h-4" aria-hidden="true" />
                      ) : (
                        <Eye className="w-4 h-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full py-2.5 rounded-xl bg-[#2d8cff] hover:bg-[#1a78f2] disabled:opacity-50 text-white text-sm font-semibold transition cursor-pointer"
                >
                  {submitting ? 'Signing in…' : 'Sign In'}
                </button>

                {allowSignup && (
                  <div className="text-center text-xs text-slate-400 pt-1">
                    New host?{' '}
                    <button
                      type="button"
                      onClick={() => {
                        setMode('signup');
                        setError(null);
                      }}
                      className="text-[#2d8cff] hover:underline font-medium cursor-pointer"
                    >
                      Create account
                    </button>
                  </div>
                )}
              </form>
            )}

            {/* JOIN MEETING BY LINK OR CODE (NO EMAIL / NO PASSWORD) */}
            {mode === 'join' && (
              <form onSubmit={handleJoinWithLink} className="space-y-4">
                <div className="space-y-1.5">
                  <label htmlFor="join-invite-code" className="block text-xs font-medium text-slate-300">
                    Invite Link or Code
                  </label>
                  <input
                    id="join-invite-code"
                    type="text"
                    required
                    value={inviteInput}
                    onChange={(e) => setInviteInput(e.target.value)}
                    placeholder="Paste your link or VM-XXXX-XXXX"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[#0f1117] border border-white/10 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-[#2d8cff]"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="join-guest-name" className="block text-xs font-medium text-slate-300">
                    Your Name
                  </label>
                  <input
                    id="join-guest-name"
                    type="text"
                    autoComplete="name"
                    required
                    minLength={2}
                    maxLength={60}
                    value={guestName}
                    onChange={(e) => setGuestName(e.target.value)}
                    placeholder="Enter your name"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[#0f1117] border border-white/10 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-[#2d8cff]"
                  />
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full py-2.5 rounded-xl bg-[#2d8cff] hover:bg-[#1a78f2] disabled:opacity-50 text-white text-sm font-semibold transition cursor-pointer"
                >
                  {submitting ? 'Joining…' : 'Join Meeting'}
                </button>

                <p className="text-[11px] text-slate-500 text-center">
                  Clients never need an account, email, or password.
                </p>
              </form>
            )}

            {/* CREATE HOST ACCOUNT */}
            {mode === 'signup' && allowSignup && (
              <form onSubmit={handleSignUp} className="space-y-3.5">
                <div className="space-y-1.5">
                  <label htmlFor="signup-name" className="block text-xs font-medium text-slate-300">
                    Full Name
                  </label>
                  <input
                    id="signup-name"
                    type="text"
                    autoComplete="name"
                    required
                    minLength={2}
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="Your name"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[#0f1117] border border-white/10 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-[#2d8cff]"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="signup-email" className="block text-xs font-medium text-slate-300">
                    Email
                  </label>
                  <input
                    id="signup-email"
                    type="email"
                    inputMode="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="host@company.com"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[#0f1117] border border-white/10 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-[#2d8cff]"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="signup-password" className="block text-xs font-medium text-slate-300">
                    Password
                  </label>
                  <input
                    id="signup-password"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={8}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="8+ characters with a number"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-[#0f1117] border border-white/10 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-[#2d8cff]"
                  />
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full py-2.5 rounded-xl bg-[#2d8cff] hover:bg-[#1a78f2] disabled:opacity-50 text-white text-sm font-semibold transition cursor-pointer"
                >
                  {submitting ? 'Creating account…' : 'Create Host Account'}
                </button>

                <div className="text-center text-xs text-slate-400 pt-1">
                  Already have an account?{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setMode('signin');
                      setError(null);
                    }}
                    className="text-[#2d8cff] hover:underline font-medium cursor-pointer"
                  >
                    Sign in
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>

        {demoMode && (
          <div className="text-center text-xs text-slate-500">
            <button
              type="button"
              disabled={submitting}
              onClick={quickHostDemo}
              className="text-slate-300 hover:text-white underline cursor-pointer"
            >
              Demo Host Sign In (Alex Rivera)
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
