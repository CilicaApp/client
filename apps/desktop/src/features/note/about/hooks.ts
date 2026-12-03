/** About this note: whether the section is open (remembered on this device) and its numbers. */
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { qk } from "@/app/queryKeys";
import { api } from "@/ipc/client";

interface AboutState {
  /** One choice for every note: someone who likes the numbers sees them everywhere. */
  open: boolean;
  toggle: () => void;
}

export const useAboutStore = create<AboutState>()(
  persist(
    (set) => ({
      open: false,
      toggle: () => set((s) => ({ open: !s.open })),
    }),
    { name: "cilica.about", version: 1 },
  ),
);

/**
 * A note's numbers, asked for only while the section is open. They are counted again when the
 * note is saved (`updatedAt` moves) and when the backend says its versions or transcript changed.
 */
export function useNoteAbout(noteId: string, updatedAt: string, enabled: boolean) {
  const queryClient = useQueryClient();
  // biome-ignore lint/correctness/useExhaustiveDependencies: a save is what makes the numbers stale
  useEffect(() => {
    if (enabled) void queryClient.invalidateQueries({ queryKey: qk.noteAbout(noteId) });
  }, [updatedAt]);
  return useQuery({
    queryKey: qk.noteAbout(noteId),
    queryFn: () => api.noteAbout(noteId),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 0,
  });
}
