# Query examples

Four worked queries for `loci_recall`. The reading rules live in
`../SKILL.md`; these show query building and reporting.

## 1. One fact

`/skill:loci-recall deploy retry count`

Call: `loci_recall(query="deploy retry count", k=3)` (project default `""`
searches all projects). Report the top hit's excerpt, its id prefix and
`created_at`. If the excerpt raises more than it answers, `loci_fetch` the
id before reporting.

## 2. One decision

`/skill:loci-recall have we decided the e2e retry count`

Query with the nouns of the question: `loci_recall(query="e2e retry
decision", k=3)`. A `[decision]`-tagged memory should surface near the top
with a high `cos=`. When two memories disagree, prefer the later
`created_at` and tell the user about the conflict.

## 3. A user preference across projects

`/skill:loci-recall does the user prefer terse replies`

User preferences are saved under project `user`, so keep the search
unscoped: `loci_recall(query="user preference terse replies", k=5,
project="")`. Do not narrow to the current repository — the preference
lives outside it.

## 4. A nonsense query that still returns hits

`/skill:loci-recall zzqqxx unlikely token phrase`

Recall has no relevance floor: this query still returns its top k (the
live probe of 2026-12-22 returned two hits near score 0.016). Low scores
and unrelated items are normal — check `cos=`, discard what does not
answer the question, and say plainly when nothing covers it. Never present
a weak hit as a remembered fact.