import { BrandMark } from "./ux";
import { PublicFooter } from "./PublicPages";
import { startGoogle } from "./GoogleSettings";

type Props = {
  googleLogin: boolean;
  pairingLogin: boolean;
  pair: string;
  onPair: (value: string) => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  error: string;
  setError: (error: string) => void;
  onSignIn: (e: React.FormEvent) => void;
};

export function LoginScreen({
  googleLogin,
  pairingLogin,
  pair,
  onPair,
  busy,
  setBusy,
  error,
  setError,
  onSignIn,
}: Props) {
  return (
    <div className="login-page">
      <form className="login-card" onSubmit={onSignIn}>
        <div className="login-brand">
          <BrandMark size={36} />
          <span>eridani</span>
        </div>
        <h1>A little more organized.</h1>
        <p className="footnote">
          Personal-account invitations create your own space. Shared-workspace invitations grant only the named workspace and role; your personal records stay separate.
        </p>
        <p>
          Your day, with Dani.{" "}
          {pairingLogin
            ? "Sign in with Google, or pair an owner device."
            : "Sign in with your linked or invited Google account."}
        </p>
        {googleLogin && (
          <button
            type="button"
            className="google-signin"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError("");
              try {
                await startGoogle("login");
              } catch (e) {
                setError((e as Error).message);
                setBusy(false);
              }
            }}
          >
            <img src="/google-sign-in.png" alt="Sign in with Google" />
          </button>
        )}
        {pairingLogin && (
          <>
            <label>
              Pairing code
              <input
                autoComplete="current-password"
                type="password"
                value={pair}
                onChange={(e) => onPair(e.target.value)}
                autoFocus
                placeholder="Enter your pairing code"
              />
            </label>
            <button className="primary" disabled={busy || !pair}>
              {busy ? "Connecting…" : "Connect to Eridani"}
            </button>
          </>
        )}
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        {pairingLogin && (
          <small>
            The pairing code opens the owner account. Invited people use Google sign-in.
          </small>
        )}
        {!pairingLogin && (
          <p className="footnote">
            Invitation-only access. <a href="/support#access">Need an invitation?</a>
          </p>
        )}
        {busy && <p role="status">Opening Google sign-in…</p>}
      </form>
      <PublicFooter />
    </div>
  );
}
