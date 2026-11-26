/** Words about who is in a note, for the note header. */

/** Just the first name: "Sam Lee" → "Sam". */
export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] || name;
}

/**
 * The quiet line in the note header while someone else is typing: "Sam is editing",
 * "Sam and Priya are editing", "3 people are editing". `null` while nobody is.
 */
export function editingLine(people: readonly { name: string; editing: boolean }[]): string | null {
  const names = people.filter((p) => p.editing).map((p) => firstName(p.name));
  if (names.length === 0) return null;
  if (names.length === 1) return `${names[0]} is editing`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are editing`;
  return `${names.length} people are editing`;
}

/** What an avatar in the header says about its person. */
export function presenceLabel(person: { name: string; editing: boolean }): string {
  return person.editing ? `${person.name} is editing` : `${person.name} is here`;
}
