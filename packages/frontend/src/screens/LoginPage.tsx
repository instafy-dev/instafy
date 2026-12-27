import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { useLocation, useNavigate } from "react-router-dom";
import { Eye, EyeClosed, NavArrowLeft, Xmark } from "iconoir-react";
import { Button, IconButton } from "../components/Button";
import { Field } from "../components/Field";
import { Heading } from "../components/Heading";
import { GitHubIcon } from "../components/IntegrationIcons";
import { Input } from "../components/Input";
import { OctoMark } from "../components/OctoMark";
import { EntryLoadingScreen } from "../components/EntryLoadingScreen";
import { InlineNotice } from "../components/InlineNotice";
import { LoadingStatus } from "../components/LoadingStatus";
import { Spinner } from "../components/Spinner";
import { Text } from "../components/Text";
import { TextLink } from "../components/TextLink";
import { ToggleIconButton } from "../components/ToggleIconButton";
import {
  hasSupabaseConfig,
  sessionPersistsAcrossLoads,
  supabase,
  supabaseAnonKey,
  supabaseUrl,
} from "../lib/supabaseClient";
import {
  dropOtherAccountLink,
  type OtherAccountSwitch,
  switchToOtherAccountLink,
  useOtherAccountLink,
} from "../auth/otherAccountLink";
import { showBackToLanding as computeShowBackToLanding } from "../lib/desktopShell";
import { AppVersionLabel } from "../components/AppVersionLabel";
import { useAuth } from "../providers/AuthProvider";
import { accountSwitchingAvailable, switchAccount, type StudioAccount } from "../auth/session";
import { useSignedInAccounts } from "../auth/useSignedInAccounts";
import { isAccountSwitchingAllowed } from "../services/runtimeController/core";
import { parseNotificationClickUrl } from "../notifications/notificationContract";
import { clearSignInReturnPath, readSignInReturnPath, readPendingNativeAuthAttempt } from "../auth/nativeAuth";
import {
  OAUTH_PROVIDER_LABELS,
  useNativeGithubAuth,
  type LoginOAuthProvider,
} from "./login/useNativeGithubAuth";
import { GoogleIcon } from "../components/IntegrationIcons";
import {
  deriveRememberedAccountProviderFromUser,
  normalizeEmail,
  parseRememberedAccounts,
  removeRememberedAccount,
  type RememberedAccount,
  upsertRememberedAccount,
} from "./login/rememberedAccounts";
import { theme } from "../styles/theme";
import { useMarketingCanvas } from "../theme/useMarketingCanvas";
import { useLoginViewport } from "./login/useLoginViewport";
import { SOCIAL_CARD_IMAGE, applyPageMeta } from "../utils/seo";

type LoginIntent = "login" | "signup";

type LoginStep = "chooseAccount" | "email" | "password" | "otp" | "recovery" | "setPassword";

// The one control whose press is in flight. It shows the Button's pending
// spinner; every other control on the page is disabled until it settles.
type PendingControl = LoginOAuthProvider | "submit" | "forgot" | "startOtp" | "resend" | "guest" | "resume";

const INVALID_CREDENTIALS_MESSAGE =
  "That email and password don't match. New here, or no password yet? We'll email you a code.";

const INVALID_OTP_MESSAGE =
  "That code has expired or isn't valid. Select Resend email to get a new one.";

function isInvalidOtp(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && typeof error.code === "string") {
    return error.code === "otp_expired";
  }
  // Older auth servers may omit the machine-readable code.
  return "message" in error && error.message === "Token has expired or is invalid";
}

function isInvalidCredentials(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && typeof error.code === "string") {
    return error.code === "invalid_credentials";
  }
  // Older auth servers may omit the machine-readable code.
  return "message" in error && error.message === "Invalid login credentials";
}

const REMEMBERED_ACCOUNTS_KEY = "instafy.rememberedAccounts";

function readLocalStorage(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocalStorage(key: string, value: string) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // ignore storage failures
  }
}

function removeLocalStorage(key: string) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore storage failures
  }
}

function parseRecoveryMode(hash: string, search: string): boolean {
  const trimmedHash = hash.startsWith("#") ? hash.slice(1) : hash;
  const hashParams = new URLSearchParams(trimmedHash);
  const searchParams = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);

  const mode = (
    hashParams.get("type") ??
    searchParams.get("type") ??
    searchParams.get("mode") ??
    ""
  ).toLowerCase();
  return mode === "recovery";
}

function buildInitials(value: string): string {
  const parts = value
    .trim()
    .split(/\s+/g)
    .filter(Boolean);
  if (parts.length === 0) {
    return "?";
  }
  if (parts.length === 1) {
    return parts[0].slice(0, 2).toUpperCase();
  }
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

function readRememberedAccounts(): RememberedAccount[] {
  return parseRememberedAccounts(readLocalStorage(REMEMBERED_ACCOUNTS_KEY));
}

function writeRememberedAccounts(accounts: RememberedAccount[]) {
  if (accounts.length === 0) {
    removeLocalStorage(REMEMBERED_ACCOUNTS_KEY);
    return;
  }
  writeLocalStorage(REMEMBERED_ACCOUNTS_KEY, JSON.stringify(accounts.slice(0, 5)));
}

function OrDivider({ compact = false }: { compact?: boolean }) {
  return (
    <div className={`${compact ? "my-4" : "my-6"} flex items-center gap-4 text-xs font-semibold text-slate-500 dark:text-slate-400`}>
      <div className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
      <span className="tracking-widest">OR</span>
      <div className="h-px flex-1 bg-slate-200 dark:bg-slate-800" />
    </div>
  );
}

type OtherAccountLinkError = { message: string; canRetry: boolean };

const OTHER_ACCOUNT_LINK_ERRORS: Record<Exclude<OtherAccountSwitch, "switched">, OtherAccountLinkError> = {
  expired: { message: "This link has expired or was already used. Ask for a new one.", canRetry: false },
  unavailable: { message: "Couldn't reach Instafy. Try again.", canRetry: true },
  signedOut: {
    message: "You're signed out here, but this link couldn't sign you in. Ask for a new link, or log in.",
    canRetry: false,
  },
  failed: { message: "This link couldn't sign you in. Ask for a new one.", canRetry: false },
};

// Where to go after switching to a link's account: the address this page's own
// ?redirect= names, when it is on this origin and not the login page, or else
// Studio. A return path kept by an earlier sign-in belongs to that sign-in, so
// it never steers a switch. Unlike the router's in-app navigation, a full load
// goes wherever its target points, so the target is resolved here and only the
// resolved absolute address is ever followed: javascript:, another site,
// //host and /.//host (which resolves to the path //host) all lead to Studio
// or stay on this origin.
function switchDestination(search: string): URL {
  const studio = new URL("/studio", window.location.origin);
  try {
    const target = new URLSearchParams(search).get("redirect");
    if (!target || target.trim().length === 0) {
      return studio;
    }
    const url = new URL(target, window.location.origin);
    // The router decodes each segment and matches /Login, /login/, //login
    // and /%6Cogin to the login page too, so the path is read the same way.
    const path = url.pathname
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/")
      .replace(/\/{2,}/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
    if (url.origin !== window.location.origin || path === "/login") {
      return studio;
    }
    // Nothing but a password reset link opens the reset form: no recovery
    // marker survives, in any repeat of the key or in the fragment.
    const isRecoveryMarker = (value: string) => value.trim().toLowerCase() === "recovery";
    for (const key of ["mode", "type"]) {
      if (url.searchParams.getAll(key).some(isRecoveryMarker)) {
        url.searchParams.delete(key);
      }
    }
    const fragment = new URLSearchParams(url.hash.replace(/^#/, ""));
    if (["mode", "type"].some((key) => fragment.getAll(key).some(isRecoveryMarker))) {
      url.hash = "";
    }
    return url;
  } catch {
    return studio;
  }
}

// Google OAuth ships dark: the button renders only once the provider is
// configured in the Supabase dashboard AND this flag is flipped in the build.
// Rendering it earlier would offer a button whose click can only produce
// "provider is not enabled".
const GOOGLE_AUTH_ENABLED =
  (import.meta.env.VITE_INSTAFY_ENABLE_GOOGLE_AUTH ?? "").trim() === "1";

export function LoginPage() {
  const {
    loading,
    user,
    sendEmailOtp,
    verifyEmailOtp,
    signInWithPassword,
    sendPasswordResetEmail,
    updatePassword,
    signInAnonymously,
  } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const embedMode = useMemo(() => {
    try {
      const params = new URLSearchParams(location.search);
      return (params.get("mode") ?? "").toLowerCase();
    } catch {
      return "";
    }
  }, [location.search]);
  const isExtensionEmbed = embedMode.startsWith("extension");
  // The document takes the same paper canvas as the page, so overscroll
  // matches it in both themes.
  useMarketingCanvas();
  const isNativeApp = Capacitor.isNativePlatform();
  const showBackToLanding = computeShowBackToLanding({ isNativeApp, isExtensionEmbed });
  const recoveryMode = useMemo(
    () => parseRecoveryMode(location.hash ?? "", location.search ?? ""),
    [location.hash, location.search],
  );
  // A link that signs in as another account than the one signed in here. The
  // Supabase client never saw it; it waits for the person to choose it.
  const otherAccountLink = useOtherAccountLink();
  const canResume = !loading && !user && !otherAccountLink && !isExtensionEmbed && !recoveryMode
    && accountSwitchingAvailable && isAccountSwitchingAllowed();
  const signedInAccounts = useSignedInAccounts(canResume).filter(account => account.email);
  const addingAccount = embedMode === "add-account" && accountSwitchingAvailable && isAccountSwitchingAllowed();

  const redirectTarget = useMemo(() => {
    const storedRedirect = addingAccount ? null : readSignInReturnPath();
    try {
      const params = new URLSearchParams(location.search);
      const redirect = params.get("redirect");
      // A sign-in that Android or the desktop shell finishes in a new process
      // reopens the app at its start page, which RequireAuth sends here as
      // ?redirect=/studio. While that sign-in is still pending, the page it
      // started from wins over the bounce.
      const bouncedFromStart = redirect === "/studio" && storedRedirect !== null && readPendingNativeAuthAttempt() !== null;
      if (redirect && redirect.trim().length > 0 && !bouncedFromStart) {
        return redirect;
      }
    } catch {
      // ignore malformed URLs
    }
    return storedRedirect ?? "/studio";
  }, [addingAccount, location.search]);

  const finishLogin = useCallback(() => {
    clearSignInReturnPath();
    navigate(redirectTarget, { replace: true });
  }, [navigate, redirectTarget]);

  const [intent, setIntent] = useState<LoginIntent>("login");
  const [invalidCredentials, setInvalidCredentials] = useState(false);
  const [step, setStep] = useState<LoginStep>("email");
  const [accountChooserDismissed, setAccountChooserDismissed] = useState(false);
  const [rememberedAccounts, setRememberedAccounts] = useState<RememberedAccount[]>(() =>
    readRememberedAccounts(),
  );
  const [email, setEmail] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [invalidOtp, setInvalidOtp] = useState(false);
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingControl, setPendingControlState] = useState<PendingControl | null>(null);
  // Mirrors pendingControl synchronously. A pending submit button is no longer
  // the form's default button, so Enter in a single-field form submits again,
  // possibly before React has re-rendered; the submit handlers check this.
  const pendingControlRef = useRef<PendingControl | null>(null);
  // Set once this page has switched to a link's account and moved on.
  const switchedToLinkRef = useRef(false);
  const setPendingControl = useCallback((control: PendingControl | null) => {
    pendingControlRef.current = control;
    setPendingControlState(control);
  }, []);
  const [awaitingBrowser, setAwaitingBrowser] = useState<LoginOAuthProvider | null>(null);
  const [otherAccountLinkError, setOtherAccountLinkError] = useState<OtherAccountLinkError | null>(null);
  const submitting = pendingControl !== null;
  const isBlocked = (control: PendingControl) => pendingControl !== null && pendingControl !== control;

  const emailRef = useRef<HTMLInputElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const otpRef = useRef<HTMLInputElement | null>(null);

  const { handleGithubLogin, handleGoogleLogin, resetNativeAuthState } = useNativeGithubAuth({
    redirectTarget,
    setError,
    setPendingProvider: setPendingControl,
    setAwaitingBrowser,
  });

  // Supabase publishes the session before verifyEmailOtp resolves. Hold the
  // normal signed-in redirect during verification as well as password setup.
  const awaitingSignupPassword = intent === "signup" &&
    (step === "setPassword" || (step === "otp" && pendingControl === "submit"));
  const { pageRef, compact, visibleHeight, obscuredHeight } = useLoginViewport(
    !loading && !(user && !recoveryMode && !awaitingSignupPassword), step, error,
  );
  const allowGuestSignIn = import.meta.env.DEV && !import.meta.env.PROD && step !== "setPassword" && !addingAccount;
  const normalizedEmail = normalizeEmail(email);
  const passwordType = passwordVisible ? "text" : "password";

  const shouldSkipInitialEmailAutofocus = useMemo(() => {
    if (typeof window === "undefined") {
      return false;
    }
    if (Capacitor.isNativePlatform()) {
      return true;
    }
    const coarsePointer = window.matchMedia?.("(pointer: coarse)")?.matches ?? false;
    const touchPoints = typeof navigator !== "undefined" && navigator.maxTouchPoints > 0;
    return coarsePointer || touchPoints;
  }, []);

  const stepAutofocusReadyRef = useRef(false);

  const stepTitle = useMemo(() => {
    if (otherAccountLink) {
      return "Switch accounts?";
    }
    if (recoveryMode) {
      return "Reset your password";
    }
    if (step === "setPassword") {
      return "Set a password";
    }
    if (step === "chooseAccount") {
      return "Log back in";
    }
    if (step === "password") {
      return "Enter your password";
    }
    if (step === "otp") {
      return "Check your inbox";
    }
    return intent === "signup" ? "Create your account" : addingAccount ? "Add account" : "Log in to Instafy";
  }, [addingAccount, intent, otherAccountLink, recoveryMode, step]);

  const stepDescription = useMemo((): string | null => {
    if (otherAccountLink) {
      const linkAccount = otherAccountLink.email ?? "another account";
      const link = otherAccountLink.recovery ? "This password reset link" : "This link";
      return user?.email
        ? `${link} is for ${linkAccount}. You're signed in as ${user.email}.`
        : `${link} is for ${linkAccount}.`;
    }
    if (recoveryMode) {
      return "Choose a new password to finish signing in.";
    }
    if (step === "setPassword") {
      return "Your email is verified. Add a password for next time, or skip and use email codes.";
    }
    if (step === "chooseAccount") {
      return "Choose an account to continue.";
    }
    if (step === "otp") {
      return normalizedEmail
        ? `Enter the verification code we just sent to ${normalizedEmail}.`
        : "Enter the verification code we just sent to your email.";
    }
    if (step === "password") {
      return null;
    }
    if (intent === "signup") {
      return "We'll email you a verification code. No password needed.";
    }
    if (addingAccount) return "Your other accounts will stay signed in.";
    // Most people have no AI subscription; the managed tier is free, and that is
    // the sentence that opens the door for them. "Your projects" named something
    // they do not have yet.
    return "Start with the AI that comes with Instafy, or bring the one you already pay for.";
  }, [addingAccount, intent, normalizedEmail, otherAccountLink, recoveryMode, step, user?.email]);

  useEffect(() => {
    applyPageMeta({
      title: recoveryMode
        ? "Reset Password · Instafy"
        : intent === "signup"
          ? "Create Account · Instafy"
          : "Log In · Instafy",
      description: "Sign in to Instafy and continue working in your project workspace.",
      image: SOCIAL_CARD_IMAGE,
    });
  }, [intent, recoveryMode]);

  useEffect(() => {
    if (!loading && user && !recoveryMode && !awaitingSignupPassword && !otherAccountLink) {
      const nextEmail = user.email?.trim() || normalizedEmail;
      if (nextEmail) {
        setRememberedAccounts((current) => {
          const next = upsertRememberedAccount(
            current,
            nextEmail,
            {
              displayName:
                typeof user.user_metadata?.full_name === "string" ? user.user_metadata.full_name : undefined,
              provider: deriveRememberedAccountProviderFromUser(user),
            },
          );
          writeRememberedAccounts(next);
          return next;
        });
      }
      // A switch to a link's account picks its own destination, which the
      // usual redirect must not replace.
      if (!switchedToLinkRef.current) {
        finishLogin();
      }
    }
  }, [loading, user, finishLogin, recoveryMode, normalizedEmail, awaitingSignupPassword, otherAccountLink]);

  useEffect(() => {
    if (recoveryMode) {
      setStep("recovery");
      setError(null);
      return;
    }
    if (
      !addingAccount &&
      (rememberedAccounts.length > 0 || signedInAccounts.length > 0) &&
      !accountChooserDismissed &&
      step === "email" &&
      normalizedEmail.length === 0
    ) {
      setStep("chooseAccount");
    }
  }, [addingAccount, recoveryMode, rememberedAccounts.length, signedInAccounts.length, accountChooserDismissed, step, normalizedEmail]);

  useEffect(() => {
    if (loading || (user && !recoveryMode && !awaitingSignupPassword)) {
      return;
    }
    if (step === "email") {
      if (!shouldSkipInitialEmailAutofocus || stepAutofocusReadyRef.current) {
        emailRef.current?.focus();
      }
    }
    if (step === "password" || step === "setPassword") {
      passwordRef.current?.focus();
    }
    if (step === "otp") {
      otpRef.current?.focus();
    }
    stepAutofocusReadyRef.current = true;
  }, [intent, loading, user, recoveryMode, step, shouldSkipInitialEmailAutofocus, awaitingSignupPassword]);

  const clearTransientState = () => {
    resetNativeAuthState();
    setError(null);
    setInvalidCredentials(false);
    setInvalidOtp(false);
    setMessage(null);
    setAwaitingBrowser(null);
    setPendingControl(null);
  };

  const handleUseOtherAccountLink = async () => {
    const link = otherAccountLink;
    if (!link || pendingControlRef.current || !supabaseUrl || !supabaseAnonKey) {
      return;
    }
    clearTransientState();
    setOtherAccountLinkError(null);
    setPendingControl("submit");
    let leaving = false;
    try {
      const outcome = await switchToOtherAccountLink(link, {
        client: supabase,
        supabaseUrl,
        anonKey: supabaseAnonKey,
        signedIn: Boolean(user),
      });
      if (outcome === "switched") {
        const destination = link.recovery
          ? new URL("/login?mode=recovery", window.location.origin)
          : switchDestination(location.search);
        switchedToLinkRef.current = true;
        // This is a completed sign-in, so a kept return path from an earlier
        // one must not steer the next.
        clearSignInReturnPath();
        if (sessionPersistsAcrossLoads) {
          // A full load, so nothing of the previous account stays in memory.
          // The controls stay busy until it happens.
          leaving = true;
          window.location.assign(destination.href);
          return;
        }
        // The session lives only in this page's memory (storage is blocked),
        // so a full load would lose it: move within the app instead, and let
        // the link go only once the move has started.
        navigate(`/${destination.pathname.replace(/^\/+/, "")}${destination.search}${destination.hash}`, {
          replace: true,
        });
        dropOtherAccountLink();
        return;
      }
      if (outcome === "signedOut") {
        // Nobody is signed in here any more, so the link and its question go,
        // and the sign-in form says what happened.
        dropOtherAccountLink();
        setError(OTHER_ACCOUNT_LINK_ERRORS.signedOut.message);
        return;
      }
      setOtherAccountLinkError(OTHER_ACCOUNT_LINK_ERRORS[outcome]);
    } finally {
      if (!leaving) {
        setPendingControl(null);
      }
    }
  };

  const handleKeepCurrentAccount = () => {
    clearTransientState();
    setOtherAccountLinkError(null);
    dropOtherAccountLink();
  };


  const handleGuestSignIn = async () => {
    clearTransientState();
    setPendingControl("guest");
    try {
      await signInAnonymously();
      finishLogin();
    } catch (err) {
      const details = err instanceof Error ? err.message : "Unable to sign in as guest.";
      setError(details);
    } finally {
      setPendingControl(null);
    }
  };

  const resumeAccount = async (account: StudioAccount) => {
    if (pendingControlRef.current !== null || !canResume || !isAccountSwitchingAllowed()) return;
    clearTransientState();
    setPendingControl("resume");
    // A return address never picks the login. Only resume a notification
    // addressed to the account that the person actually selected.
    const click = parseNotificationClickUrl(redirectTarget);
    const target = click?.accountId === account.userId ? redirectTarget : "/studio";
    const switched = await switchAccount(account, target, navigate => {
      if (isAccountSwitchingAllowed()) navigate();
    }).catch(() => false);
    if (!switched) setError("This account is no longer available. Try signing in again.");
    setPendingControl(null);
    return switched;
  };

  const handleContinueFromEmail = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingControlRef.current !== null) {
      return;
    }
    const nextEmail = normalizeEmail(email);
    if (!nextEmail) {
      setError("Enter your email address.");
      return;
    }
    const existing = signedInAccounts.find(account => normalizeEmail(account.email) === nextEmail);
    if (existing && await resumeAccount(existing)) return;
    clearTransientState();
    setAccountChooserDismissed(true);
    setEmail(nextEmail);
    setPassword("");
    setOtpCode("");
    if (intent === "signup") {
      await handleStartOtp("submit");
    } else {
      setStep("password");
    }
  };

  const handleEditEmail = () => {
    clearTransientState();
    setAccountChooserDismissed(true);
    setPassword("");
    setOtpCode("");
    setStep("email");
  };

  const handlePasswordContinue = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingControlRef.current !== null) {
      return;
    }
    const nextEmail = normalizeEmail(email);
    if (!nextEmail) {
      setError("Enter your email address.");
      return;
    }
    if (!password) {
      setError("Enter your password.");
      return;
    }

    clearTransientState();
    setPendingControl("submit");
    try {
      await signInWithPassword(nextEmail, password);
      setRememberedAccounts((current) => {
        const next = upsertRememberedAccount(current, nextEmail, { provider: "email" });
        writeRememberedAccounts(next);
        return next;
      });
      finishLogin();
    } catch (err) {
      const invalid = isInvalidCredentials(err);
      setInvalidCredentials(invalid);
      setError(invalid ? INVALID_CREDENTIALS_MESSAGE : "Unable to sign in right now. Try again.");
    } finally {
      setPendingControl(null);
    }
  };

  const handleStartOtp = async (control: "submit" | "startOtp" = "startOtp") => {
    if (pendingControlRef.current !== null) {
      return;
    }
    const nextEmail = normalizeEmail(email);
    if (!nextEmail) {
      setError("Enter your email address.");
      return;
    }
    clearTransientState();
    setAccountChooserDismissed(true);
    setPendingControl(control);
    try {
      await sendEmailOtp(nextEmail);
      setEmail(nextEmail);
      setOtpCode("");
      setStep("otp");
    } catch (err) {
      const details = err instanceof Error ? err.message : "Unable to send a sign-in code.";
      setError(details);
    } finally {
      setPendingControl(null);
    }
  };

  const handleVerifyOtp = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingControlRef.current !== null) {
      return;
    }
    const nextEmail = normalizeEmail(email);
    if (!nextEmail) {
      setError("Enter your email address.");
      return;
    }
    const token = otpCode.replace(/\s+/g, "");
    if (!token) {
      setError("Enter the sign-in code from your email.");
      return;
    }

    clearTransientState();
    setPendingControl("submit");
    try {
      await verifyEmailOtp(nextEmail, token);
      setRememberedAccounts((current) => {
        const next = upsertRememberedAccount(current, nextEmail, { provider: "email" });
        writeRememberedAccounts(next);
        return next;
      });
      if (intent === "signup") {
        setPassword("");
        setPasswordConfirm("");
        setPasswordVisible(false);
        setStep("setPassword");
      } else {
        finishLogin();
      }
    } catch (err) {
      const invalid = isInvalidOtp(err);
      setInvalidOtp(invalid);
      const details = invalid
        ? INVALID_OTP_MESSAGE
        : err instanceof Error ? err.message : "Unable to verify code.";
      setError(details);
    } finally {
      setPendingControl(null);
    }
  };

  const handleResendOtp = async () => {
    const nextEmail = normalizeEmail(email);
    if (!nextEmail) {
      return;
    }
    clearTransientState();
    setPendingControl("resend");
    try {
      await sendEmailOtp(nextEmail);
      setOtpCode("");
      setMessage("New code sent. Use the latest email.");
      otpRef.current?.focus();
    } catch (err) {
      const details = err instanceof Error ? err.message : "Unable to resend code.";
      setError(details);
    } finally {
      setPendingControl(null);
    }
  };

  const handleForgotPassword = async () => {
    const nextEmail = normalizeEmail(email);
    if (!nextEmail) {
      setError("Enter your email address first.");
      return;
    }
    clearTransientState();
    setPendingControl("forgot");
    try {
      await sendPasswordResetEmail(nextEmail);
      setMessage(`Password reset email sent to ${nextEmail}. Open the link to set a new password.`);
    } catch (err) {
      const details = err instanceof Error ? err.message : "Unable to send reset email.";
      setError(details);
    } finally {
      setPendingControl(null);
    }
  };

  const handlePasswordUpdate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingControlRef.current !== null) {
      return;
    }
    if (step === "setPassword" && !user) {
      setError("Your session ended. Sign in again to set a password.");
      return;
    }
    if (!password) {
      setError("Enter a new password.");
      return;
    }
    if (password.length < 8) {
      setError("Use at least 8 characters.");
      return;
    }
    if (!passwordConfirm) {
      setError("Confirm your new password.");
      return;
    }
    if (password !== passwordConfirm) {
      setError("Passwords do not match.");
      return;
    }
    clearTransientState();
    setPendingControl("submit");
    try {
      await updatePassword(password);
      setPassword("");
      setPasswordConfirm("");
      finishLogin();
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? err.code : null;
      setError(
        code === "weak_password"
          ? "Choose a stronger password."
          : code === "same_password"
            ? "Choose a different password from your current one."
            : "Unable to save password right now. Try again.",
      );
    } finally {
      setPendingControl(null);
    }
  };

  const handleSkipPassword = () => {
    if (pendingControlRef.current !== null) return;
    setPassword("");
    setPasswordConfirm("");
    finishLogin();
  };

  const touchRememberedAccount = (account: RememberedAccount) => {
    setRememberedAccounts((current) => {
      const next = upsertRememberedAccount(current, account.email, {
        displayName: account.displayName,
        provider: account.provider,
      });
      writeRememberedAccounts(next);
      return next;
    });
  };

  const handleContinueWithPassword = () => {
    clearTransientState();
    setAccountChooserDismissed(true);
    setOtpCode("");
    setStep("password");
  };

  const handleSelectAccount = (account: RememberedAccount) => {
    clearTransientState();
    setIntent("login");
    setAccountChooserDismissed(true);
    setEmail(account.email);
    setPassword("");
    setOtpCode("");
    touchRememberedAccount(account);
    if (account.provider === "github") {
      void handleGithubLogin();
      return;
    }
    if (account.provider === "google") {
      void handleGoogleLogin();
      return;
    }
    setStep("password");
  };

  const handleRemoveAccount = (accountEmail: string) => {
    setRememberedAccounts((current) => {
      const next = removeRememberedAccount(current, accountEmail);
      writeRememberedAccounts(next);
      if (next.length === 0 && step === "chooseAccount") {
        setStep("email");
      }
      return next;
    });
  };

  const handleUseAnotherAccount = () => {
    clearTransientState();
    setIntent("login");
    setAccountChooserDismissed(true);
    setEmail("");
    setPassword("");
    setOtpCode("");
    setStep("email");
  };

  const handleCreateAccount = () => {
    handleUseAnotherAccount();
    setIntent("signup");
  };

  // The desktop shell hands sign-in to the system browser, and that wait has
  // no end the app can see. It is the only pending state that needs words; it
  // sits under the controls that started it, and pressing a provider again is
  // the retry.
  const resumeButtons = canResume && signedInAccounts.length > 0 ? (
    <div className="space-y-2">
      {signedInAccounts.map(account => (
        <Button key={account.slot} variant="outline" radius="full" fullWidth
          isDisabled={submitting} onPress={() => void resumeAccount(account)} data-testid="login-resume-account">
          <span className="min-w-0 truncate">Continue as {account.email}</span>
        </Button>
      ))}
    </div>
  ) : null;
  const browserHandoff = awaitingBrowser ? (
    <LoadingStatus className="w-full justify-center" data-testid="login-browser-handoff">
      {`Waiting for ${OAUTH_PROVIDER_LABELS[awaitingBrowser]} in your browser…`}
    </LoadingStatus>
  ) : null;

  const renderForm = () => {
    if (otherAccountLink) {
      return (
        <div className="mt-8 space-y-3" data-testid="login-other-account-link">
          {otherAccountLinkError ? (
            <InlineNotice tone="danger" role="alert" data-testid="login-other-account-link-error">
              {otherAccountLinkError.message}
            </InlineNotice>
          ) : null}
          {!otherAccountLinkError || otherAccountLinkError.canRetry ? (
            <Button
              variant="primary"
              size="lg"
              radius="full"
              className="w-full justify-center px-6 py-3 text-sm font-semibold"
              onPress={() => void handleUseOtherAccountLink()}
              isPending={pendingControl === "submit"}
              isDisabled={isBlocked("submit")}
            >
              {user ? "Switch accounts" : "Continue with this link"}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            radius="full"
            fullWidth
            onPress={handleKeepCurrentAccount}
            isDisabled={submitting}
          >
            {user ? "Stay signed in" : "Not now"}
          </Button>
        </div>
      );
    }

    if (step === "chooseAccount") {
      return (
        <div className={compact ? "mt-4 space-y-4" : "mt-8 space-y-6"}>
          <div className="space-y-3">
            {resumeButtons}
            {rememberedAccounts.map((account) => {
              if (signedInAccounts.some(entry => normalizeEmail(entry.email) === account.email)) return null;
              const initials = buildInitials(account.displayName);
              const isGithubAccount = account.provider === "github";
              // The chip is a plain button (it wraps an avatar and two lines),
              // so it mirrors the shared Button's pending contract by hand:
              // presses are ignored while anything is in flight, and only the
              // chip that started the sign-in swaps its badge for the spinner.
              const chipPending = pendingControl === account.provider && email === account.email;
              const avatarClasses =
                "flex h-12 w-12 items-center justify-center rounded-full bg-primary-600 text-sm font-bold text-white";

              return (
                <div
                  key={account.email}
                  className="flex items-center gap-3 rounded-full border border-slate-200 bg-white px-4 py-3 shadow-sm transition hover:border-slate-300 dark:border-slate-800 dark:bg-slate-950/40 dark:hover:border-slate-700"
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (pendingControlRef.current === null) {
                        handleSelectAccount(account);
                      }
                    }}
                    aria-disabled={submitting || undefined}
                    data-pending={chipPending || undefined}
                    data-disabled={(submitting && !chipPending) || undefined}
                    className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-primary-400/40 focus-visible:ring-offset-2 focus-visible:ring-offset-white data-[disabled]:opacity-60 dark:focus-visible:ring-offset-slate-950"
                    aria-label={
                      account.provider === "github"
                        ? `Continue with GitHub as ${account.email}`
                        : account.provider === "google"
                          ? `Continue with Google as ${account.email}`
                          : `Continue with password as ${account.email}`
                    }
                  >
                    <div className="relative shrink-0">
                      <div className={avatarClasses} aria-hidden="true">
                        {initials}
                      </div>
                      {isGithubAccount ? (
                        <span className="absolute -bottom-0.5 -right-0.5 inline-flex h-5 w-5 items-center justify-center rounded-full border border-white bg-slate-900 text-white shadow-sm dark:border-slate-950 dark:bg-white dark:text-slate-900">
                          {chipPending ? (
                            <Spinner size="xs" tone="current" aria-hidden="true" />
                          ) : (
                            <GitHubIcon className="h-3 w-3" />
                          )}
                        </span>
                      ) : account.provider === "google" ? (
                        <span className="absolute -bottom-0.5 -right-0.5 inline-flex h-5 w-5 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-700 shadow-sm dark:border-slate-950">
                          {chipPending ? (
                            <Spinner size="xs" tone="current" aria-hidden="true" />
                          ) : (
                            <GoogleIcon className="h-3 w-3" />
                          )}
                        </span>
                      ) : null}
                    </div>
                    {/*
                      Name and email only. The provider is already stated by
                      the badge on the avatar; a pill beside the name and a
                      "Continue with GitHub" line under the email said the same
                      thing twice more, which crowded the chip without adding
                      anything. The badge stays because it is the compact form.
                      The button's aria-label still names the provider, so the
                      affordance survives for anyone who cannot see the badge.
                    */}
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold text-slate-900 dark:text-slate-50">
                        {account.displayName}
                      </div>
                      <div className="truncate text-xs text-slate-600 dark:text-slate-300">
                        {account.email}
                      </div>
                    </div>
                  </button>
                  <IconButton
                    aria-label={`Remove ${account.email}`}
                    variant="ghost"
                    radius="full"
                    size="sm"
                    onPress={() => handleRemoveAccount(account.email)}
                    isDisabled={submitting}
                    className="text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-50"
                  >
                    <Xmark className="h-4 w-4" aria-hidden="true" />
                  </IconButton>
                </div>
              );
            })}
            {browserHandoff}
          </div>

          <OrDivider compact={compact} />

          <div className="space-y-3">
            <Button
              variant="outline"
              radius="full"
              size="lg"
              fullWidth
              onPress={handleUseAnotherAccount}
              isDisabled={submitting}
            >
              Log in to another account
            </Button>
            <Button
              variant="outline"
              radius="full"
              size="lg"
              fullWidth
              onPress={handleCreateAccount}
              isDisabled={submitting}
            >
              Create account
            </Button>
          </div>
        </div>
      );
    }

    if (step === "password") {
      return (
        <div className={compact ? "mt-4 space-y-4" : "mt-8 space-y-6"}>
          <div>
            <Text variant="fieldLabel" tone="secondary">
              Email address
            </Text>
            <div className="mt-2 flex items-center gap-2 rounded-full border border-slate-200 bg-white px-4 py-3 text-sm dark:border-slate-800 dark:bg-slate-950/40">
              <div className="min-w-0 flex-1 truncate font-medium text-slate-900 dark:text-slate-50">
                {normalizedEmail}
              </div>
              <Button
                onPress={handleEditEmail}
                isDisabled={submitting}
                variant="text"
                tone="accent"
                size="xs"
                radius="full"
              >
                Edit
              </Button>
            </div>
          </div>

          <form onSubmit={handlePasswordContinue} className={compact ? "space-y-3" : "space-y-5"}>
            {error ? (
              <InlineNotice tone="danger" role="alert" id="login-error" data-testid="login-error">
                {error}
              </InlineNotice>
            ) : null}
            <div>
              <Text as="label" htmlFor="password" variant="bodyStrong" className="sr-only">
                Password
              </Text>
              <div className="relative mt-2">
                <Input
                  ref={passwordRef}
                  id="password"
                  aria-describedby={error ? "login-error" : undefined}
                  type={passwordType}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                  radius="full"
                  size="lg"
                  className="pr-12"
                  placeholder="Password"
                  autoComplete="current-password"
                />
                <ToggleIconButton
                  appearance="bare"
                  isSelected={passwordVisible}
                  onPress={() => setPasswordVisible((value) => !value)}
                  aria-label={passwordVisible ? "Hide password" : "Show password"}
                  size="sm"
                  radius="full"
                  // Centred with auto margins, not a translate: the Button presses
                  // in with a translate that would replace -50% and drop the eye.
                  className="absolute inset-y-0 right-2 my-auto"
                >
                  {passwordVisible ? (
                    <EyeClosed className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Eye className="h-4 w-4" aria-hidden="true" />
                  )}
                </ToggleIconButton>
              </div>

              <div className="mt-3">
                <Button
                  onPress={handleForgotPassword}
                  isPending={pendingControl === "forgot"}
                  isDisabled={isBlocked("forgot")}
                  variant="text"
                  tone="accent"
                  size="sm"
                  radius="full"
                >
                  Forgot password?
                </Button>
                {message ? (
                  <Text role="status" tone="muted" className="mt-2" data-testid="login-message">
                    {message}
                  </Text>
                ) : null}
              </div>
            </div>

            <Button
              type="submit"
              variant={invalidCredentials ? "outline" : "primary"}
              size="lg"
              radius="full"
              className="w-full justify-center px-6 py-3 text-sm font-semibold"
              isPending={pendingControl === "submit"}
              isDisabled={isBlocked("submit") || normalizedEmail.length === 0 || password.length === 0}
            >
              Continue
            </Button>
          </form>

          <OrDivider compact={compact} />

          <div className="space-y-2">
            <Button
              variant={invalidCredentials ? "primary" : "outline"}
              radius="full"
              size="lg"
              fullWidth
              onPress={() => void handleStartOtp()}
              isPending={pendingControl === "startOtp"}
              isDisabled={isBlocked("startOtp") || normalizedEmail.length === 0}
            >
              Email me a code instead
            </Button>
            <Text variant="caption" tone="muted" className="block text-center">
              No password yet? Get a sign-in code by email. It works whether or not you
              already have an account.
            </Text>
          </div>
        </div>
      );
    }

    if (step === "otp") {
      return (
        <div className={compact ? "mt-4 space-y-4" : "mt-8 space-y-6"}>
          <form onSubmit={handleVerifyOtp} className={compact ? "space-y-3" : "space-y-5"}>
            {error ? <InlineNotice tone="danger" role="alert" id="login-error" data-testid="login-error">{error}</InlineNotice> : null}
            <div>
              <Text as="label" htmlFor="otp" variant="bodyStrong" className="sr-only">
                Verification code
              </Text>
              <Input
                ref={otpRef}
                id="otp"
                aria-describedby={error ? "login-error" : undefined}
                value={otpCode}
                onChange={(event) => {
                  setOtpCode(event.target.value);
                  setError(null);
                  setInvalidOtp(false);
                }}
                required
                aria-label="Verification code"
                aria-invalid={invalidOtp || undefined}
                radius="full"
                size="lg"
                placeholder="Enter the code"
                autoComplete="one-time-code"
                inputMode="numeric"
              />
            </div>

            <Button
              type="submit"
              variant="primary"
              size="lg"
              radius="full"
              className="w-full justify-center px-6 py-3 text-sm font-semibold"
              isPending={pendingControl === "submit"}
              isDisabled={isBlocked("submit") || otpCode.trim().length === 0}
            >
              Continue
            </Button>
          </form>

          <div className="space-y-2">
            <Button
              onPress={handleResendOtp}
              isPending={pendingControl === "resend"}
              isDisabled={isBlocked("resend")}
              variant="text"
              tone="neutral"
              size="sm"
              radius="full"
              fullWidth
            >
              Resend email
            </Button>
            {message ? (
              <Text role="status" tone="muted" className="text-center" data-testid="login-message">
                {message}
              </Text>
            ) : null}
          </div>

          <OrDivider compact={compact} />

          <Button
            variant="outline"
            radius="full"
            size="lg"
            fullWidth
            onPress={intent === "signup" ? handleEditEmail : handleContinueWithPassword}
            isDisabled={submitting}
          >
            {intent === "signup" ? "Use a different email" : "Continue with password"}
          </Button>
        </div>
      );
    }

    if (step === "recovery" || step === "setPassword") {
      return (
        <div className={compact ? "mt-4" : "mt-8"}>
          <form onSubmit={handlePasswordUpdate} className={compact ? "space-y-3" : "space-y-5"}>
            {error ? (
              <InlineNotice tone="danger" role="alert" id="login-error" data-testid="login-error">
                {error}
              </InlineNotice>
            ) : null}
            <Field label="New password" htmlFor="password" hint="Use at least 8 characters.">
              <div className="relative">
                <Input
                  ref={passwordRef}
                  id="password"
                  aria-describedby={error ? "login-error" : undefined}
                  type={passwordType}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                  radius="full"
                  size="lg"
                  className="pr-12"
                  placeholder="Create a new password"
                  autoComplete="new-password"
                />
                <ToggleIconButton
                  appearance="bare"
                  isSelected={passwordVisible}
                  onPress={() => setPasswordVisible((value) => !value)}
                  aria-label={passwordVisible ? "Hide password" : "Show password"}
                  size="sm"
                  radius="full"
                  // Centred with auto margins, not a translate: the Button presses
                  // in with a translate that would replace -50% and drop the eye.
                  className="absolute inset-y-0 right-2 my-auto"
                >
                  {passwordVisible ? (
                    <EyeClosed className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Eye className="h-4 w-4" aria-hidden="true" />
                  )}
                </ToggleIconButton>
              </div>
            </Field>

            <Field label="Confirm password" htmlFor="passwordConfirm">
              <Input
                id="passwordConfirm"
                aria-describedby={error ? "login-error" : undefined}
                type={passwordType}
                value={passwordConfirm}
                onChange={(event) => setPasswordConfirm(event.target.value)}
                required
                radius="full"
                size="lg"
                placeholder="Repeat your password"
                autoComplete="new-password"
              />
            </Field>

            <Button
              type="submit"
              variant="primary"
              size="lg"
              radius="full"
              className="w-full justify-center px-6 py-3 text-sm font-semibold"
              isPending={pendingControl === "submit"}
              isDisabled={isBlocked("submit") || password.length === 0 || passwordConfirm.length === 0}
            >
              {step === "setPassword" ? "Save password" : "Update password"}
            </Button>
          </form>
          {step === "setPassword" ? (
            <Button
              variant="ghost"
              radius="full"
              fullWidth
              className="mt-4"
              onPress={handleSkipPassword}
              isDisabled={submitting}
            >
              Skip for now
            </Button>
          ) : null}
        </div>
      );
    }

    // Email leads. A single "Continue with GitHub" at the top of the only sign-in
    // screen tells a non-developer, louder than any sentence can, that the
    // product is not for them. The developer path survives below the divider at
    // lower weight, where it costs one glance to the people who want it.
    return (
      <div className={compact ? "mt-4 space-y-4" : "mt-8 space-y-6"}>
        <form onSubmit={handleContinueFromEmail} className={compact ? "space-y-3" : "space-y-5"}>
          {error ? <InlineNotice tone="danger" role="alert" id="login-error" data-testid="login-error">{error}</InlineNotice> : null}
          <div>
            <Text as="label" htmlFor="email" variant="bodyStrong" className="sr-only">
              Email address
            </Text>
            <Input
              ref={emailRef}
              id="email"
              aria-describedby={error ? "login-error" : undefined}
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
              radius="full"
              size="lg"
              placeholder="you@example.com"
              autoComplete="email"
            />
          </div>

          <Button
            type="submit"
            variant="primary"
            size="lg"
            radius="full"
            className="w-full justify-center px-6 py-3 text-sm font-semibold"
            isPending={pendingControl === "submit"}
            isDisabled={isBlocked("submit") || normalizeEmail(email).length === 0}
          >
            {intent === "signup" ? "Send verification code" : "Continue"}
          </Button>
        </form>

        <Button
          variant="ghost"
          radius="full"
          fullWidth
          onPress={intent === "signup" ? handleUseAnotherAccount : handleCreateAccount}
          isDisabled={submitting}
        >
          {intent === "signup" ? "Already have an account? Log in" : "Create account"}
        </Button>

        <OrDivider compact={compact} />

        <div className="space-y-2">
          <Button
            variant="outline"
            radius="full"
            size="sm"
            fullWidth
            icon={<GitHubIcon className="h-4 w-4" />}
            onPress={handleGithubLogin}
            isPending={pendingControl === "github"}
            isDisabled={isBlocked("github") || !hasSupabaseConfig || isExtensionEmbed}
          >
            Continue with GitHub
          </Button>
          {GOOGLE_AUTH_ENABLED ? (
            <Button
              variant="outline"
              radius="full"
              size="sm"
              fullWidth
              icon={<GoogleIcon className="h-4 w-4" />}
              onPress={handleGoogleLogin}
              isPending={pendingControl === "google"}
              isDisabled={isBlocked("google") || !hasSupabaseConfig || isExtensionEmbed}
            >
              Continue with Google
            </Button>
          ) : null}
          {browserHandoff}
        </div>
      </div>
    );
  };

  const renderBody = () => (
    <div>
      <div className="text-center">
        {/* A smaller logo leaves room for the form above a software keyboard;
            both sizes stay on the same flat canvas. */}
        <OctoMark colorway="crew" className={`${compact ? "mb-2 h-8 w-8" : "mb-5 h-12 w-12"} mx-auto text-brand-ink dark:text-brand-paper`} />
        <Heading level={1} variant="section" className="tracking-tight">
          {stepTitle}
        </Heading>
        {stepDescription ? (
          <Text variant={compact ? "bodyCompact" : "bodyLg"} tone="secondary" className={`mx-auto ${compact ? "mt-2" : "mt-4"} max-w-sm`}>
            {stepDescription}
          </Text>
        ) : null}
      </div>
      {renderForm()}
      {resumeButtons && step !== "chooseAccount" ? (
        <div className="mt-5 border-t border-slate-200 pt-4 dark:border-slate-700">{resumeButtons}</div>
      ) : null}
    </div>
  );

  // Keep the sign-in form out of the handoff for an existing session. Password
  // recovery, optional signup password setup and the choice to switch to a
  // link's account remain available while signed in.
  if (loading || (user && !recoveryMode && !awaitingSignupPassword && !otherAccountLink)) {
    return <EntryLoadingScreen />;
  }

  return (
    <div
      ref={pageRef}
      className="relative isolate w-full overflow-x-clip bg-[var(--marketing-canvas)] text-slate-900 dark:text-slate-100"
      style={{
        minHeight: visibleHeight,
        paddingTop: "var(--instafy-safe-area-inset-top, 0px)",
        paddingRight: "var(--instafy-safe-area-inset-right, 0px)",
        paddingBottom: `calc(${obscuredHeight}px + var(--instafy-safe-area-inset-bottom, 0px))`,
        paddingLeft: "var(--instafy-safe-area-inset-left, 0px)",
      }}
      data-compact-layout={compact || undefined}
      data-testid="login-page"
    >
      {!isExtensionEmbed ? (
        // The landing's paper and dot grid, full-bleed behind the card at sm+
        // widths. Phones keep plain paper so the form reads cleanly, and
        // extension embeds stay plain; the web and desktop-shell surfaces both
        // get the grid in both themes.
        <div
          aria-hidden="true"
          data-testid="login-dot-grid"
          className="marketing-dot-grid pointer-events-none absolute inset-0 z-0 hidden sm:block"
        />
      ) : null}

      <div
        className={[
          "relative z-10 mx-auto flex w-full max-w-2xl flex-col items-center px-4 sm:px-6",
          compact ? "justify-start py-3" : "justify-start py-6",
          compact || isExtensionEmbed ? "" : "sm:justify-center sm:py-16",
          compact ? "" : "[@media(max-height:740px)]:justify-start [@media(max-height:740px)]:py-6",
        ].join(" ")}
        style={{ minHeight: `max(0px, calc(${visibleHeight}px - var(--instafy-safe-area-inset-top, 0px) - var(--instafy-safe-area-inset-bottom, 0px)))` }}
      >
        <div className="relative w-full max-w-[340px] sm:max-w-[400px]">
          <section
            className={[
              "w-full p-0",
              // The card carves a bounded region out of the dot-grid canvas.
              // It is opaque, so no dot shows through the form and the logo
              // sits on a flat surface. Extension embeds are narrow, plain
              // panels and never reach the sm: card styles.
              "sm:rounded-[32px] sm:border sm:border-slate-200/70 sm:bg-white sm:shadow-[0_18px_60px_rgba(15,23,42,0.12)] sm:dark:border-[color:var(--color-studio-dark-panel-border)] sm:dark:bg-[var(--color-studio-dark-panel)] sm:dark:shadow-[0_18px_60px_rgba(0,0,0,0.5)]",
              compact ? "sm:p-4" : isExtensionEmbed ? "sm:p-6" : "sm:p-8 sm:[@media(max-height:740px)]:p-6",
            ].join(" ")}
          >
            {showBackToLanding || allowGuestSignIn ? (
              <div
                className={[
                  "flex items-center gap-3",
                  showBackToLanding && allowGuestSignIn
                    ? "justify-between"
                    : showBackToLanding
                      ? "justify-start"
                      : "justify-end",
                ].join(" ")}
              >
                {showBackToLanding ? (
                  <TextLink
                    to="/"
                    aria-label="Back to landing"
                    underline={false}
                    className="inline-flex items-center gap-1.5 rounded-full px-2 py-2 text-sm font-semibold text-slate-600 transition hover:bg-slate-100/80 hover:text-slate-900 dark:text-slate-200 dark:hover:bg-slate-800/40 dark:hover:text-slate-50"
                  >
                    <NavArrowLeft className="h-5 w-5" aria-hidden="true" />
                    <span>Back</span>
                  </TextLink>
                ) : null}

                {allowGuestSignIn ? (
                  <Button
                    onPress={handleGuestSignIn}
                    isPending={pendingControl === "guest"}
                    isDisabled={isBlocked("guest")}
                    variant="ghost"
                    size="sm"
                    radius="full"
                    className={`${theme.button.secondary} justify-center`}
                  >
                    Continue as guest
                  </Button>
                ) : null}
              </div>
            ) : null}

            <div className={compact ? "mt-3" : "mt-6"}>
              {renderBody()}

              {message && step !== "otp" && step !== "password" ? (
                <InlineNotice tone="success" role="status" className="mt-6" data-testid="login-message">
                  {message}
                </InlineNotice>
              ) : null}
              {error && step === "chooseAccount" ? (
                <InlineNotice tone="danger" role="alert" id="login-error" className="mt-6" data-testid="login-error">
                  {error}
                </InlineNotice>
              ) : null}

              {!recoveryMode ? (
                <div className={`${compact ? "mt-6" : "mt-10"} flex items-center justify-center gap-3 text-xs text-slate-500 dark:text-slate-400`}>
                  <TextLink to="/terms" size="xs" tone="muted" target="_blank" rel="noreferrer">
                    Terms of Use
                  </TextLink>
                  <span className="text-slate-300 dark:text-slate-600">|</span>
                  <TextLink to="/privacy" size="xs" tone="muted" target="_blank" rel="noreferrer">
                    Privacy Policy
                  </TextLink>
                </div>
              ) : null}

              {!recoveryMode ? (
                <div className="mt-3 flex items-center justify-center text-[11px] text-slate-400 dark:text-slate-500">
                  <AppVersionLabel />
                </div>
              ) : null}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
