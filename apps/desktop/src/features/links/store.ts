/** The graph's few options, remembered between launches. */
import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { GraphFilter } from "./graphModel";

interface GraphOptions extends GraphFilter {
  set: (patch: Partial<GraphFilter>) => void;
}

export const useGraphOptions = create<GraphOptions>()(
  persist(
    (set) => ({
      people: true,
      tags: false,
      missing: true,
      set: (patch) => set(patch),
    }),
    {
      name: "cilica.graph",
      // 1: "Colour by" went; notes take their category's colour whenever it has one.
      version: 1,
      migrate: (persisted) => {
        const { colorBy: _, ...rest } = persisted as GraphFilter & { colorBy?: unknown };
        return rest;
      },
      partialize: ({ people, tags, missing }) => ({ people, tags, missing }),
    },
  ),
);
