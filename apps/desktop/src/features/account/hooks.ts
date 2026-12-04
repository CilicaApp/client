/**
 * The account on a server: its status (kept fresh by `account_changed` events in
 * app/backendEvents.ts), signing in (with a password, or a passkey through the browser),
 * refreshing and signing out.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useReducer, useRef } from "react";
import { useBackendEvent } from "@/app/backendEvents";
import { qk } from "@/app/queryKeys";
import { api, errorMessage, isTauri, toAppError } from "@/ipc/client";
import { toast } from "@/lib/toast";
import { initialSignIn, signInReducer } from "./signIn";

/**
 * Cilica Cloud's address, for "Sign in to Cilica". The one place it is written: change it here
 * to point the app at another hosted server.
 */
export const CILICA_CLOUD_URL = "https://cloud.cilica.si";
/** Cilica Cloud's plans, for people deciding whether to sign in to it. */
export const CILICA_PLANS_URL = "https://cilica.si/pricing";
/** How to run a Cilica server of your own, for people choosing to self-host. */
export const CILICA_SELF_HOST_URL = "https://cilica.si/self-host";

/** How the app is used: just this computer, or signed in to a server. No network. */
export function useAccountStatus() {
  return useQuery({
    queryKey: qk.account,
    queryFn: () => api.accountStatus(),
    staleTime: Infinity,
  });
}

/** Asks the server about the account again when shown, so the plan and its state are current. */
export function useRefreshAccount(enabled: boolean) {
  const queryClient = useQueryClient();
  const refresh = useMutation({
    mutationFn: () => api.accountRefresh(),
    onSuccess: (status) => queryClient.setQueryData(qk.account, status),
  });
  const { mutate } = refresh;
  useEffect(() => {
    if (enabled) mutate();
  }, [enabled, mutate]);
  return refresh;
}

/** Signs out, then shows "Just this computer". */
export function useSignOut() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.accountSignOut(),
    onSuccess: (status) => queryClient.setQueryData(qk.account, status),
    onError: (error) =>
      toast.error("Cilica did not sign out", { description: errorMessage(error) }),
  });
}

/** Opens a web page in the system browser (a new tab in the browser preview). */
export function openInBrowser(url: string) {
  if (!isTauri) {
    window.open(url, "_blank", "noopener");
    return;
  }
  void import("@tauri-apps/plugin-opener")
    .then((m) => m.openUrl(url))
    .catch((error) =>
      toast.error("The page did not open", {
        description: `${errorMessage(error)} Open ${url} in your browser.`,
      }),
    );
}

/**
 * The sign-in flow on screen: look up a server, sign in with a password (and a two-factor code),
 * or start signing in with a passkey (the backend opens the browser) and wait for
 * `sign_in_finished`; cancel. Leaving the screen while waiting cancels the sign-in.
 */
export function useServerSignIn() {
  const queryClient = useQueryClient();
  const [state, dispatch] = useReducer(signInReducer, initialSignIn);
  const waiting = useRef(false);
  waiting.current =
    state.phase === "waiting" || state.phase === "starting" || state.phase === "code";

  useBackendEvent("sign_in_finished", (event) =>
    dispatch({ type: "finished", id: event.id, error: event.error }),
  );

  // Stop waiting when the person leaves the screen
  useEffect(
    () => () => {
      if (waiting.current) cancelBoth();
    },
    [],
  );

  const check = useCallback(async (address: string) => {
    dispatch({ type: "check" });
    try {
      dispatch({ type: "found", server: await api.accountInspectServer(address) });
    } catch (error) {
      dispatch({ type: "failed", message: toAppError(error).message });
    }
  }, []);

  const start = useCallback(
    async (address: string) => {
      dispatch({ type: "start" });
      try {
        dispatch({ type: "started", signIn: await api.accountStartSignIn(address) });
      } catch (error) {
        const appError = toAppError(error);
        dispatch({ type: "failed", message: appError.message });
        // Signed in from another window meanwhile: show it
        if (appError.code === "conflict")
          void queryClient.invalidateQueries({ queryKey: qk.account });
      }
    },
    [queryClient],
  );

  const begin = useCallback((url: string) => dispatch({ type: "begin", url }), []);

  /** Signs in with the password; the account then shows as signed in, or a code is asked for. */
  const signInWithPassword = useCallback(
    async (url: string, email: string, password: string) => {
      dispatch({ type: "submit" });
      try {
        const result = await api.accountSignInWithPassword(url, email, password);
        if (result.type === "needs_code") {
          dispatch({ type: "needs_code", server: result.server });
          return;
        }
        queryClient.setQueryData(qk.account, result.status);
        dispatch({ type: "signed_in" });
      } catch (error) {
        const appError = toAppError(error);
        dispatch({ type: "refused", message: appError.message });
        if (appError.code === "conflict")
          void queryClient.invalidateQueries({ queryKey: qk.account });
      }
    },
    [queryClient],
  );

  /** Finishes a password sign-in with a code from the authenticator app, or a backup code. */
  const verifyCode = useCallback(
    async (code: string, backup: boolean) => {
      dispatch({ type: "submit" });
      try {
        queryClient.setQueryData(qk.account, await api.accountVerifyCode(code, backup));
        dispatch({ type: "signed_in" });
      } catch (error) {
        dispatch({ type: "refused", message: toAppError(error).message });
      }
    },
    [queryClient],
  );

  const cancel = useCallback(() => {
    dispatch({ type: "cancel" });
    cancelBoth();
  }, []);

  const reset = useCallback(() => dispatch({ type: "reset" }), []);

  return { state, check, begin, signInWithPassword, verifyCode, start, cancel, reset };
}

/** Drops whatever sign-in is waiting: one in the browser, or one waiting for its code. */
function cancelBoth() {
  void api.accountCancelSignIn().catch(() => undefined);
  void api.accountCancelCode().catch(() => undefined);
}
