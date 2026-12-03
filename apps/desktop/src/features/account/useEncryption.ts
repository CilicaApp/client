/**
 * End-to-end encryption and devices on screen. The status, the devices and the requests to
 * approve are kept fresh by `encryption_changed` and `device_approvals_changed` (see
 * app/backendEvents.ts). A recovery key lives only in the state of the flow that asked for it,
 * until the person confirms they saved it.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { qk } from "@/app/queryKeys";
import { api, errorMessage, isTauri } from "@/ipc/client";
import type { EncryptionStatus } from "@/ipc/types";
import { toast } from "@/lib/toast";

/** Where encryption stands. `check` asks the server again once when the screen opens. */
export function useEncryptionStatus(check = false) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: qk.encryption,
    queryFn: () => api.encryptionStatus(),
    staleTime: Infinity,
  });
  useEffect(() => {
    if (!check) return;
    void api
      .encryptionRefresh()
      .then((status) => queryClient.setQueryData(qk.encryption, status))
      .catch(() => undefined);
  }, [check, queryClient]);
  return query;
}

/**
 * Everything the encryption flow does, shared by the setup step and Settings: set up, unlock by
 * approval or recovery key, show a recovery key until it is confirmed, and check the keys again.
 */
export function useEncryptionFlow() {
  const queryClient = useQueryClient();
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const settle = useCallback(
    (status: EncryptionStatus) => queryClient.setQueryData(qk.encryption, status),
    [queryClient],
  );

  const setUp = useMutation({
    mutationFn: () => api.encryptionSetUp(),
    onSuccess: (key) => setRecoveryKey(key.code),
  });
  const newRecoveryKey = useMutation({
    mutationFn: () => api.encryptionNewRecoveryKey(),
    onSuccess: (key) => setRecoveryKey(key.code),
    onError: (error) =>
      toast.error("Cilica did not make a new recovery key", {
        description: errorMessage(error),
      }),
  });
  const confirmRecoveryKey = useMutation({
    mutationFn: () => api.encryptionConfirmRecoveryKey(),
    onSuccess: (status) => {
      settle(status);
      setRecoveryKey(null);
    },
  });
  const requestApproval = useMutation({
    mutationFn: () => api.encryptionRequestApproval(),
    onSuccess: settle,
  });
  const cancelApproval = useMutation({
    mutationFn: () => api.encryptionCancelApproval(),
    onSuccess: settle,
  });
  const recover = useMutation({
    mutationFn: (key: string) => api.encryptionRecover(key),
    onSuccess: settle,
  });
  const unlockWithPasskey = useMutation({
    mutationFn: () => api.encryptionUnlockWithPasskey(),
    onSuccess: settle,
  });
  const startFresh = useMutation({
    mutationFn: () => api.encryptionStartFresh(),
    onSuccess: settle,
  });
  const checkAgain = useMutation({
    mutationFn: () => api.encryptionRefresh(),
    onSuccess: settle,
  });
  const openPasskeyPage = useMutation({
    mutationFn: () => api.encryptionOpenPasskeyPage(),
    onError: (error) =>
      toast.error("Cilica did not open the page", {
        description: errorMessage(error),
      }),
  });

  return {
    /** The recovery key on screen, until it is confirmed as saved. */
    recoveryKey,
    setUp,
    newRecoveryKey,
    confirmRecoveryKey,
    requestApproval,
    cancelApproval,
    recover,
    unlockWithPasskey,
    startFresh,
    checkAgain,
    openPasskeyPage,
  };
}

export type EncryptionFlow = ReturnType<typeof useEncryptionFlow>;

/**
 * Makes the account's keys as soon as it needs them. Encryption isn't optional, so there's nothing
 * to ask: the first device makes them and shows the recovery key. Once each time the account
 * needs keys; a failure waits for the person to try again.
 */
export function useAutoSetUp(status: EncryptionStatus | undefined, flow: EncryptionFlow) {
  const needs = status?.type === "needs_set_up";
  const started = useRef(false);
  const { mutate } = flow.setUp;
  useEffect(() => {
    if (!needs) {
      started.current = false;
      return;
    }
    if (started.current) return;
    started.current = true;
    mutate();
  }, [needs, mutate]);
}

/** Saves a recovery key as a text file where the person chooses. Resolves false when they cancel. */
export async function saveRecoveryKeyFile(code: string): Promise<boolean> {
  const name = "Cilica recovery key.txt";
  if (!isTauri) {
    // The preview downloads the key alone; the app writes it with what it is for
    const url = URL.createObjectURL(
      new Blob([`Cilica recovery key\n\n${code}\n`], { type: "text/plain" }),
    );
    const link = Object.assign(document.createElement("a"), {
      href: url,
      download: name,
    });
    link.click();
    URL.revokeObjectURL(url);
    return true;
  }
  const { save } = await import("@tauri-apps/plugin-dialog");
  const path = await save({
    defaultPath: name,
    filters: [{ name: "Text", extensions: ["txt"] }],
  });
  if (!path) return false;
  await api.encryptionSaveRecoveryKey(code, path);
  return true;
}

/** The account's devices, while encryption is on here. */
export function useDevices(enabled: boolean) {
  return useQuery({
    queryKey: qk.devices,
    queryFn: () => api.devicesList(),
    enabled,
  });
}

/** Removes another device; the list comes back without it. */
export function useRemoveDevice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.devicesRemove(id),
    onSuccess: (devices) => queryClient.setQueryData(qk.devices, devices),
    onError: (error) =>
      toast.error("Cilica did not remove the device", {
        description: errorMessage(error),
      }),
  });
}

/**
 * The account's passkeys, while encryption is on here. While `watching` (a passkey is being added
 * in the browser) it looks again every few seconds and when the window comes back into focus.
 */
export function usePasskeys(enabled: boolean, watching = false) {
  return useQuery({
    queryKey: qk.passkeys,
    queryFn: () => api.passkeysList(),
    enabled,
    refetchInterval: watching ? 3000 : false,
    refetchOnWindowFocus: true,
  });
}

/** Adds a passkey: right here in the web editor, or in the browser the app opens. */
export function useAddPasskey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.passkeysAdd(),
    onSuccess: (adding) => {
      if (adding.type === "added") queryClient.setQueryData(qk.passkeys, adding.passkeys);
    },
  });
}

/** Removes a passkey; the list comes back without it. */
export function useRemovePasskey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.passkeysRemove(id),
    onSuccess: (passkeys) => queryClient.setQueryData(qk.passkeys, passkeys),
    onError: (error) =>
      toast.error("Cilica did not remove the passkey", {
        description: errorMessage(error),
      }),
  });
}

/** New devices waiting for this one to approve them. */
export function useDeviceApprovals() {
  return useQuery({
    queryKey: qk.deviceApprovals,
    queryFn: () => api.devicesApprovals(),
    staleTime: Infinity,
  });
}

/** Approve or deny a new device; the list comes back without it. */
export function useAnswerDevice() {
  const queryClient = useQueryClient();
  const onSuccess = (requests: Awaited<ReturnType<typeof api.devicesApprovals>>) =>
    queryClient.setQueryData(qk.deviceApprovals, requests);
  const approve = useMutation({
    mutationFn: (id: string) => api.devicesApprove(id),
    onSuccess: (requests) => {
      onSuccess(requests);
      void queryClient.invalidateQueries({ queryKey: qk.devices });
    },
  });
  const deny = useMutation({
    mutationFn: (id: string) => api.devicesDeny(id),
    onSuccess,
  });
  return { approve, deny };
}
