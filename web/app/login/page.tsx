'use client';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { useRef, useState } from 'react';

type Answer = { ok?: boolean; error?: string; needsCode?: boolean; challenge?: string; via?: 'telegram' | 'key'; expired?: boolean; wrong?: boolean };

export default function Login() {
  const [pw, setPw] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'password' | 'code'>('password');
  const [challenge, setChallenge] = useState('');
  const [via, setVia] = useState<'telegram' | 'key'>('telegram');
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);

  const send = async (withCode: boolean) => {
    setBusy(true);
    setErr('');
    // Brave looks like Chrome to the server: say so, for the sign-in message on Telegram.
    const browser = (navigator as any).brave ? 'Brave' : undefined;
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: pw, browser, ...(withCode ? { code, challenge } : {}) }),
    }).catch(() => null);
    const r: Answer = res ? await res.json().catch(() => ({})) : { error: 'Couldn’t reach Trove. Check your connection.' };
    if (res?.ok) {
      const next = new URLSearchParams(location.search).get('next') || '/';
      location.href = next.startsWith('/') && !next.startsWith('//') ? next : '/';
      return;
    }
    setBusy(false);
    if (r.needsCode) {
      if (r.challenge) setChallenge(r.challenge);
      if (r.via) setVia(r.via);
      if (step === 'password' || r.expired || !withCode) {
        setStep('code');
        setNote(r.error || '');
        setCode('');
        if (r.expired) setErr(r.error || '');
      } else setErr(r.error || 'That code isn’t right.');
      requestAnimationFrame(() => codeRef.current?.focus());
      return;
    }
    if (res?.status === 401 && step === 'code') {
      setStep('password');
      setNote('');
    }
    setErr(r.error || 'That didn’t work. Check the password and try again.');
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (step === 'password') {
      if (!pw) return setErr('Enter your password.');
      return send(false);
    }
    if (!code.trim()) return setErr(via === 'telegram' ? 'Enter the code from Telegram.' : 'Enter an API key.');
    return send(true);
  };

  return (
    <main className="center-page">
      <form className="login" onSubmit={submit}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/icons/logo.svg" alt="" width={36} height={36} style={{ borderRadius: 9 }} />
        {step === 'password' ? (
          <>
            <h1>Sign in to Trove</h1>
            <p>Your personal library, archived in Notion.</p>
            <label className="sr" htmlFor="pw">Password</label>
            <input id="pw" className="input" type="password" placeholder="Password" autoFocus autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} aria-invalid={!!err} aria-describedby={err ? 'login-error' : undefined} />
          </>
        ) : (
          <>
            <h1>Approve this browser</h1>
            <p>{note || (via === 'telegram' ? 'Enter the code Trove sent to your Telegram.' : 'Enter one of your API keys.')}</p>
            <label className="sr" htmlFor="code">{via === 'telegram' ? 'Code from Telegram, or an API key' : 'API key'}</label>
            <input
              id="code"
              ref={codeRef}
              className="input"
              placeholder={via === 'telegram' ? '6-digit code or API key' : 'API key'}
              autoComplete="one-time-code"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              aria-invalid={!!err}
              aria-describedby={err ? 'login-error' : undefined}
            />
          </>
        )}
        {err && <p id="login-error" className="form-error">{err}</p>}
        <button className="btn primary lg" disabled={busy}>
          {busy ? <span className="spinner" aria-label="Signing in" /> : <>{step === 'password' ? 'Continue' : 'Sign in'} <ArrowRight size={16} /></>}
        </button>
        {step === 'code' && (
          <div className="login-alt">
            <button type="button" className="btn ghost sm" onClick={() => { setStep('password'); setErr(''); setNote(''); }} disabled={busy}>
              <ArrowLeft size={14} /> Back
            </button>
            {via === 'telegram' && (
              <button type="button" className="btn ghost sm" onClick={() => send(false)} disabled={busy}>
                Send a new code
              </button>
            )}
          </div>
        )}
      </form>
    </main>
  );
}
