'use client';
import { Download, LifeBuoy, ShieldCheck, ShieldOff } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import useSWR, { mutate } from 'swr';
import { api } from '@/components/api';
import { Panel, Row, Section, Status } from '@/components/settings-ui';
import { CodeBox } from '@/components/ui';

export type TwoFactor = { enabled: boolean; since: string | null; recoveryLeft: number; disabledByEnv: boolean };

const STATUS = '/api/auth/2fa';
export const useTwoFactor = () => useSWR<TwoFactor>(STATUS, (u: string) => api(u));

/**
 * Confirms it's you before something sensitive: the code from your authenticator app when
 * two-factor authentication is on, else the password. `run` gets what to send and throws on failure.
 */
export function Confirm({
  id, twoFactor, recovery, prompt, action, danger, run, onCancel,
}: {
  id: string;
  twoFactor: boolean;
  recovery?: boolean;
  prompt: ReactNode;
  action: string;
  danger?: boolean;
  run: (proof: { code?: string; password?: string }) => Promise<void>;
  onCancel?: () => void;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const label = twoFactor ? (recovery ? 'Code from your authenticator app, or a recovery code' : 'Code from your authenticator app') : 'Password';

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!value.trim()) return setErr(twoFactor ? 'Enter the code.' : 'Enter your password.');
    setBusy(true);
    setErr('');
    try {
      await run(twoFactor ? { code: value.trim() } : { password: value });
    } catch (e: any) {
      setErr(e?.message || String(e));
      setValue('');
      setBusy(false);
      return;
    }
    setBusy(false);
  };

  return (
    <form className="set-form" onSubmit={submit}>
      <p className="set-hint">{prompt}</p>
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <div className="set-inline">
        <input
          id={id}
          className={`input${twoFactor ? ' mono' : ''}`}
          type={twoFactor ? 'text' : 'password'}
          inputMode={twoFactor && !recovery ? 'numeric' : undefined}
          autoComplete={twoFactor ? 'one-time-code' : 'current-password'}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-invalid={!!err}
          aria-describedby={err ? `${id}-error` : undefined}
        />
        <button className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy}>
          {busy && <span className="spinner" />} {action}
        </button>
        {onCancel && (
          <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        )}
      </div>
      {err && (
        <p id={`${id}-error`} className="form-error" role="alert">
          {err}
        </p>
      )}
    </form>
  );
}

type Setup = { secret: string; uri: string; qr: string; token: string };
type Flow = null | { kind: 'start' } | { kind: 'scan'; setup: Setup } | { kind: 'codes'; codes: string[]; fresh: boolean } | { kind: 'off' } | { kind: 'recovery' };

const grouped = (s: string) => s.match(/.{1,4}/g)?.join(' ') || s;

function download(codes: string[]) {
  const text = `Trove recovery codes (${location.host})\nEach works once in place of the code from your authenticator app.\nMade ${new Date().toLocaleString()}\n\n${codes.join('\n')}\n`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = 'trove-recovery-codes.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function SecuritySection() {
  const { data: tf, error } = useTwoFactor();
  const [flow, setFlow] = useState<Flow>(null);
  const on = !!tf?.enabled;
  const done = () => {
    setFlow(null);
    mutate(STATUS);
  };

  return (
    <Section id="security" title="Security" desc="Who can sign in to Trove. API keys, the Telegram bot and email keep working whatever you choose here.">
      <Panel
        title="Two-factor authentication"
        desc="Every sign-in, in every browser, also needs the 6-digit code from an authenticator app (Apple Passwords, 1Password, Google Authenticator, Authy…). Someone who learns your password still can’t get in."
        foot={
          <span className="set-hint">
            Lost your phone and your recovery codes? Set <code>TROVE_2FA=off</code> in Vercel and redeploy, sign in, then set it up again.
          </span>
        }
      >
        <Row
          icon={on ? <ShieldCheck size={17} /> : <ShieldOff size={17} />}
          title="Authenticator app"
          desc={
            on
              ? `On since ${new Date(tf!.since!).toLocaleDateString(undefined, { dateStyle: 'medium' })}.`
              : 'Off. A browser Trove hasn’t seen before needs a code sent to your Telegram instead.'
          }
          status={
            error ? (
              <Status kind="err">{error.message}</Status>
            ) : tf?.disabledByEnv ? (
              <Status kind="warn">TROVE_2FA=off in Vercel: the password works without a code</Status>
            ) : tf ? (
              <Status kind={on ? 'ok' : 'warn'}>{on ? 'On' : 'Off'}</Status>
            ) : undefined
          }
        >
          {tf && !flow && (
            <button className={`btn sm${on ? ' danger' : ' primary'}`} onClick={() => setFlow({ kind: on ? 'off' : 'start' })}>
              {on ? 'Turn off' : 'Turn on'}
            </button>
          )}
        </Row>
        {on && (
          <Row
            icon={<LifeBuoy size={17} />}
            title="Recovery codes"
            desc="Each works once in place of a code, if you lose your phone."
            status={<Status kind={tf!.recoveryLeft > 3 ? 'ok' : 'warn'}>{tf!.recoveryLeft} left</Status>}
          >
            {!flow && (
              <button className="btn sm" onClick={() => setFlow({ kind: 'recovery' })}>
                New codes
              </button>
            )}
          </Row>
        )}

        {flow?.kind === 'start' && (
          <div className="set-block">
            <Confirm
              id="tf-start"
              twoFactor={false}
              prompt="Confirm it’s you to set up two-factor authentication."
              action="Continue"
              onCancel={() => setFlow(null)}
              run={async (proof) => {
                const setup = await api<Setup>(STATUS, { method: 'POST', json: { action: 'setup', ...proof } });
                setFlow({ kind: 'scan', setup });
              }}
            />
          </div>
        )}

        {flow?.kind === 'scan' && (
          <Scan
            setup={flow.setup}
            onCancel={() => setFlow(null)}
            onDone={(codes) => {
              setFlow({ kind: 'codes', codes, fresh: true });
              mutate(STATUS);
            }}
          />
        )}

        {flow?.kind === 'codes' && (
          <div className="set-block">
            {flow.fresh && <Status kind="ok">Two-factor authentication is on. Signing in now takes a code from the app.</Status>}
            <p className="set-hint">
              <strong>Save these recovery codes</strong> somewhere safe, like your password manager. Each works once in place of a code. They won’t be shown again.
            </p>
            <CodeBox>{flow.codes.join('\n')}</CodeBox>
            <div className="set-inline">
              <button className="btn" onClick={() => download(flow.codes)}>
                <Download size={14} /> Download
              </button>
              <button className="btn primary" onClick={done}>
                I’ve saved them
              </button>
            </div>
          </div>
        )}

        {flow?.kind === 'off' && (
          <div className="set-block">
            <Confirm
              id="tf-off"
              twoFactor
              recovery
              danger
              prompt="Turning it off means the password is enough again in browsers you’ve approved."
              action="Turn off"
              onCancel={() => setFlow(null)}
              run={async (proof) => {
                await api(STATUS, { method: 'POST', json: { action: 'off', ...proof } });
                done();
              }}
            />
          </div>
        )}

        {flow?.kind === 'recovery' && (
          <div className="set-block">
            <Confirm
              id="tf-recovery"
              twoFactor
              prompt="New codes replace the old ones, which stop working."
              action="Make new codes"
              onCancel={() => setFlow(null)}
              run={async (proof) => {
                const r = await api<{ recoveryCodes: string[] }>(STATUS, { method: 'POST', json: { action: 'recovery', ...proof } });
                setFlow({ kind: 'codes', codes: r.recoveryCodes, fresh: false });
                mutate(STATUS);
              }}
            />
          </div>
        )}
      </Panel>
    </Section>
  );
}

function Scan({ setup, onCancel, onDone }: { setup: Setup; onCancel: () => void; onDone: (codes: string[]) => void }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^\d{6}$/.test(code.replace(/\s+/g, ''))) return setErr('Enter the 6-digit code the app shows.');
    setBusy(true);
    setErr('');
    try {
      const r = await api<{ recoveryCodes: string[] }>(STATUS, { method: 'POST', json: { action: 'finish', token: setup.token, code: code.replace(/\s+/g, '') } });
      onDone(r.recoveryCodes);
    } catch (e: any) {
      setErr(e?.message || String(e));
      setBusy(false);
    }
  };

  return (
    <div className="set-block">
      <ol className="set-steps">
        <li>
          In your authenticator app, add an account: <strong>scan this QR code</strong> with your phone, or on this device choose to enter a setup key.
        </li>
        <li>Enter the 6-digit code the app shows for Trove.</li>
      </ol>
      <div className="set-qr-row">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="set-qr" src={`data:image/svg+xml;utf8,${encodeURIComponent(setup.qr)}`} width={168} height={168} alt="QR code to add Trove to your authenticator app" />
        <div className="set-form">
          <span className="field-label">Setup key</span>
          <CodeBox>{grouped(setup.secret)}</CodeBox>
          <a className="set-link" href={setup.uri}>
            Open in an authenticator app on this device
          </a>
        </div>
      </div>
      <form className="set-form" onSubmit={submit}>
        <label className="field-label" htmlFor="tf-code">
          Code from the app
        </label>
        <div className="set-inline">
          <input
            id="tf-code"
            className="input mono"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={7}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            aria-invalid={!!err}
            aria-describedby={err ? 'tf-code-error' : undefined}
          />
          <button className="btn primary" disabled={busy}>
            {busy && <span className="spinner" />} Turn on
          </button>
          <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        </div>
        {err && (
          <p id="tf-code-error" className="form-error" role="alert">
            {err}
          </p>
        )}
      </form>
    </div>
  );
}
