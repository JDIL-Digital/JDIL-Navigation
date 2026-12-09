import { useState, useEffect } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import { supabase } from '../lib/supabase'
import JDILLogo from '../components/ui/JDILLogo'
import OTPScreen from '../components/ui/OTPScreen'
import { useTheme } from '../context/ThemeContext'
import { isAllowedEmail, DOMAIN_ERROR, recordFailedAttempt } from '../utils/authValidation'

export default function LoginPage() {
  const { verifyPassword, sendOTP, verifyOTP } = useAuth()
  const { dark, toggle } = useTheme()
  const navigate = useNavigate()

  const [email, setEmail]       = useState('')
  const [password, setPassword] = useState('')
  const [error, setError]       = useState('')
  const [loading, setLoading]   = useState(false)
  const [showPwd, setShowPwd]   = useState(false)
  const [idleBanner, setIdleBanner] = useState(false)

  // Show the "logged out due to inactivity" banner if we were redirected here
  // by the idle-timeout. Auto-dismisses after 10s; clears the flag immediately.
  useEffect(() => {
    let cleared = false
    try {
      if (sessionStorage.getItem('jdil-idle-logout')) {
        sessionStorage.removeItem('jdil-idle-logout')
        setIdleBanner(true)
        cleared = true
      }
    } catch { /* ignore */ }
    if (!cleared) return
    const t = setTimeout(() => setIdleBanner(false), 10000)
    return () => clearTimeout(t)
  }, [])

  // OTP step
  const [step, setStep]         = useState('form')   // 'form' | 'otp'
  const [otpLoading, setOtpLoading] = useState(false)
  const [otpError, setOtpError]     = useState('')

  // ── Cross-tab login detection ─────────────────────────────────────────────
  // While the user is on the "check your email" waiting screen, watch for the
  // session being created in ANOTHER tab (e.g. they clicked the magic link,
  // which logged in in a new tab). Supabase stores the session in localStorage,
  // which syncs across same-origin tabs — so this original tab can detect it
  // and move straight into the app.
  useEffect(() => {
    if (step !== 'otp') return

    // Primary: onAuthStateChange fires SIGNED_IN when the token appears (incl.
    // cross-tab via the localStorage sync that supabase-js listens to).
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if ((event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') && session) {
        navigate('/', { replace: true })
      }
    })

    // Backup: raw 'storage' event — if the supabase auth token key is written
    // by another tab, re-read the session and redirect once it's present.
    async function onStorage(e) {
      if (e.key && e.key.includes('-auth-token') && e.newValue) {
        const { data: { session } } = await supabase.auth.getSession()
        if (session) navigate('/', { replace: true })
      }
    }
    window.addEventListener('storage', onStorage)

    return () => {
      subscription.unsubscribe()
      window.removeEventListener('storage', onStorage)
    }
  }, [step, navigate])

  // ── Password + OTP (2FA): validate password, then send a 6-digit code ─────
  async function handleSubmit(e) {
    e.preventDefault()
    setError('')
    if (!isAllowedEmail(email)) { setError(DOMAIN_ERROR); return }

    setLoading(true)
    // Confirm credentials without creating a lasting session.
    const { error: pwErr } = await verifyPassword(email, password)
    if (pwErr) { setError(pwErr.message); setLoading(false); return }

    // Password OK → send the OTP and move to the code screen.
    const { error: otpErr } = await sendOTP(email)
    setLoading(false)
    if (otpErr) { setError(`Could not send code: ${otpErr.message}`); return }
    setStep('otp')
  }

  // ── OTP login (passwordless) — email a 6-digit code ───────────────────────
  async function handleSendOTP() {
    setError('')
    if (!isAllowedEmail(email)) { setError(DOMAIN_ERROR); return }

    setLoading(true)
    const { error: otpErr } = await sendOTP(email)
    setLoading(false)
    if (otpErr) { setError(`Could not send code: ${otpErr.message}`); return }
    setStep('otp')
  }

  // ── Step 2: verify OTP code ───────────────────────────────────────────────
  async function handleVerify(token) {
    setOtpError('')
    setOtpLoading(true)

    const { error: err } = await verifyOTP(email, token)
    setOtpLoading(false)

    if (err) {
      // Record failed attempt for lockout tracking
      recordFailedAttempt(email)
      setOtpError(err.message || 'Invalid or expired code. Please try again.')
      return
    }

    // Success — onAuthStateChange fires, ProtectedRoute takes over
    navigate('/')
  }

  async function handleResend() {
    setOtpError('')
    const { error: err } = await sendOTP(email)
    if (err) setOtpError(`Could not resend code: ${err.message}`)
  }

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div
      className="relative min-h-screen flex items-center justify-center md:justify-start px-4 py-10 bg-cover bg-center bg-no-repeat"
      style={{ backgroundImage: "url('/login-bg.jpg')" }}
    >
      {/* Overlay: flat + darker on mobile (card centers over it); on md+ a
          left-dark → right-clear gradient that keeps the left-docked card
          readable while letting the rig on the right breathe. */}
      <div className="pointer-events-none absolute inset-0 bg-black/45 dark:bg-black/60 md:bg-transparent md:bg-gradient-to-r md:from-black/55 md:via-black/20 md:to-transparent md:dark:from-black/75 md:dark:via-black/40 md:dark:to-transparent" />

      {/* Theme toggle */}
      <button
        onClick={toggle}
        className="fixed top-4 right-4 z-20 p-2 rounded-full bg-white/10 backdrop-blur-xl shadow-lg border border-white/20 text-white hover:bg-white/20 transition-all duration-200"
        title="Toggle dark mode"
      >
        {dark ? (
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z" />
          </svg>
        ) : (
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
          </svg>
        )}
      </button>

      <div className="relative z-10 w-full max-w-md md:ml-16 lg:ml-24 xl:ml-32">
        {idleBanner && (
          <div className="mb-4 flex items-start justify-between gap-3 bg-amber-50/90 dark:bg-amber-900/30 backdrop-blur-sm border border-amber-200/80 dark:border-amber-700/50 text-amber-800 dark:text-amber-200 text-sm rounded-lg px-4 py-3">
            <span>You were logged out due to inactivity. Please sign in again.</span>
            <button
              onClick={() => setIdleBanner(false)}
              className="shrink-0 text-amber-500 hover:text-amber-700 dark:hover:text-amber-200"
              aria-label="Dismiss"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        )}
        <div className="relative overflow-hidden bg-white/10 dark:bg-slate-900/40 backdrop-blur-3xl rounded-3xl border border-white/30 dark:border-white/10 shadow-[0_25px_50px_-12px_rgba(0,0,0,0.45),inset_0_1px_0_0_rgba(255,255,255,0.35)] p-8">
          {/* iOS-style top light highlight ("light hitting the glass from above") */}
          <div className="pointer-events-none absolute inset-0 rounded-3xl bg-gradient-to-b from-white/15 via-transparent to-transparent" />

          <div className="relative z-10">
          {/* Logo */}
          <div className="flex flex-col items-center mb-8">
            <div className="bg-white/80 rounded-xl p-3 shadow-sm">
              <JDILLogo size="lg" />
            </div>
            <div className="mt-3 text-center">
              <p className="text-base font-bold text-white tracking-wide drop-shadow">Navigation</p>
              <p className="text-xs text-white/80">Material Tracking System</p>
            </div>
          </div>

          {step === 'form' ? (
            <>
              {/* ── Password form ── */}
              <form onSubmit={handleSubmit} className="space-y-5">
                <div>
                  <label className="block text-sm font-medium text-white mb-1">Email Address</label>
                  <input
                    type="email"
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl bg-white/15 backdrop-blur-xl border border-white/25 text-white placeholder:text-white/60 focus:outline-none focus:ring-2 focus:ring-white/40 focus:border-transparent text-sm transition"
                    placeholder="you@jindalmumbai.com"
                    required
                    autoComplete="email"
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-white mb-1">Password</label>
                  <div className="relative">
                    <input
                      type={showPwd ? 'text' : 'password'}
                      value={password}
                      onChange={e => setPassword(e.target.value)}
                      className="w-full px-3 py-2 pr-10 rounded-xl bg-white/15 backdrop-blur-xl border border-white/25 text-white placeholder:text-white/60 focus:outline-none focus:ring-2 focus:ring-white/40 focus:border-transparent text-sm transition"
                      placeholder="••••••••"
                      required
                      autoComplete="current-password"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPwd(p => !p)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-white/70 hover:text-white"
                    >
                      {showPwd ? (
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                        </svg>
                      ) : (
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                        </svg>
                      )}
                    </button>
                  </div>
                </div>

                <div className="text-right -mt-2">
                  <Link to="/forgot-password" className="text-sm text-green-300 hover:text-green-200 font-medium drop-shadow-sm">
                    Forgot password?
                  </Link>
                </div>

                {error && (
                  <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-400 text-sm rounded-lg px-4 py-3">
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading}
                  className="btn-primary w-full flex items-center justify-center gap-2 py-2.5 text-base shadow-lg shadow-green-700/30 hover:shadow-xl hover:shadow-green-700/40 transition-all duration-200 disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {loading && (
                    <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  )}
                  {loading ? 'Sending code…' : 'Sign In'}
                </button>

                {/* OTP alternative */}
                <div className="flex items-center gap-3">
                  <div className="flex-1 h-px bg-white/20" />
                  <span className="text-xs text-white/60">or</span>
                  <div className="flex-1 h-px bg-white/20" />
                </div>
                <button
                  type="button"
                  onClick={handleSendOTP}
                  disabled={loading}
                  className="w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-white/15 backdrop-blur-xl border border-white/30 text-white font-medium text-sm hover:bg-white/25 transition-all duration-200 disabled:opacity-60"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                  </svg>
                  Email me a 6-digit code
                </button>
                <p className="text-center text-xs text-white/70">
                  Faster login: use the 6-digit code from your email instead of clicking a link.
                </p>
              </form>

              <p className="text-center text-sm text-white/80 mt-6">
                Don't have an account?{' '}
                <Link to="/register" className="text-green-300 hover:text-green-200 font-semibold">
                  Register
                </Link>
              </p>

              {/* Divider + Admin login */}
              <div className="flex items-center gap-3 mt-6">
                <div className="flex-1 h-px bg-white/20" />
                <span className="text-xs text-white/60 shrink-0">or</span>
                <div className="flex-1 h-px bg-white/20" />
              </div>

              <Link
                to="/admin-login"
                className="mt-4 w-full flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-white/15 backdrop-blur-xl border border-white/30 text-sm font-medium text-white hover:bg-white/25 transition-all duration-200"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
                </svg>
                Login as Admin
              </Link>
            </>
          ) : (
            /* ── OTP screen ── */
            <OTPScreen
              email={email}
              onVerify={handleVerify}
              onBack={() => { setStep('form'); setOtpError('') }}
              onResend={handleResend}
              loading={otpLoading}
              error={otpError}
              darkTheme={false}
              glass
            />
          )}
          </div>
        </div>

        <p className="text-center text-xs text-white/60 mt-4 drop-shadow">
          © {new Date().getFullYear()} Jindal Drilling &amp; Industries Ltd.
        </p>
      </div>
    </div>
  )
}
