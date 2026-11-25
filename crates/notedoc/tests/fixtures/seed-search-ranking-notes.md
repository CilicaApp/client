---
aliases: [FTS ranking, search relevance]
---
# Search ranking notes

FTS5 with `bm25()` gets us most of the way. Titles should outrank bodies, and transcripts come last.

```sql
SELECT note_id, bm25(notes_fts, 10.0, 4.0, 1.0) AS rank
FROM notes_fts
WHERE notes_fts MATCH ?
ORDER BY rank
LIMIT 20;
```

- Prefix matching on the last term so results appear while typing.
- Highlight with `highlight()`, but cap excerpts at about 90 characters.
- Recency breaks ties.

Should meeting titles count more than note titles? Do people search transcripts by speaker?

Compare with the onboarding review numbers before we change ranking.
