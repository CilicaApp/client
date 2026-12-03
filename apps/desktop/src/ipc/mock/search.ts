/**
 * Structured search, facets and thread search for the mock: notes through the shared in-memory
 * search (ipc/local/search.ts), threads here.
 */

import { makeExcerpt } from "@/ipc/local/notes";
import { findNotes, searchFacets } from "@/ipc/local/search";
import type { Message, NoteQuery, SearchFacets, SearchHit, ThreadHit } from "@/ipc/types";
import type { MockContext, MockState } from "./state";

export function searchCommands({ state }: MockContext) {
  return {
    findNotes(query: NoteQuery, limit: number): SearchHit[] {
      return findNotes(state, query, limit);
    },
    searchFacets(): SearchFacets {
      return searchFacets(state);
    },
    searchThreads(query: string, limit: number): ThreadHit[] {
      return searchThreads(state, query, limit);
    },
  };
}

function words(text: string): string[] {
  return text.toLowerCase().split(/\s+/).filter(Boolean);
}

// ───────── Threads ─────────

function messageText(message: Message): string {
  return message.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
}

function searchThreads(state: MockState, query: string, limit: number): ThreadHit[] {
  const terms = words(query);
  const first = terms[0];
  if (!first) return [];
  const hits: ThreadHit[] = [];
  const threads = [...state.threads].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  for (const thread of threads) {
    if (hits.length >= limit) break;
    const texts = state.messages
      .filter((m) => m.thread_id === thread.id)
      .map(messageText)
      .filter(Boolean);
    const all = `${thread.title}\n${texts.join("\n")}`.toLowerCase();
    if (!terms.every((t) => all.includes(t))) continue;
    const source = texts.find((t) => t.toLowerCase().includes(first)) ?? thread.title;
    hits.push({ thread, excerpt: makeExcerpt(source.replace(/\s+/g, " "), terms) });
  }
  return hits;
}
