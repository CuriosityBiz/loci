# Save examples

Six bad saves with the reason each is bad, then six good saves — one per
type tag. The rules live in `../SKILL.md`; these are worked examples.

## Bad saves

1. `[ops-fact] The Lemonade API key is OPENAI_API_KEY=sk-EXAMPLE-not-real-000.`
   Bad: a secret. Credentials are never saved, even when the user pastes
   them into the session — the store keeps them verbatim. (The value above
   is a placeholder; a real key is still never saved.)
2. `[ops-fact] Traceback (most recent call last): File "server.py", line 42,
   in recall ... KeyError: 'lemonade-embed'`
   Bad: transient output. A stack trace with an obvious fix can be rerun;
   save the gotcha and the fix in one sentence and name the file instead.
3. `[decision] def retry(step): return step.attempts < 3`
   Bad: code that lives in git. Save the reason or the invariant ("the
   harness retries a failed step 3 times") and name the path.
4. `[decision] We fixed it and it works now.`
   Bad: pronouns that need the session. A later session cannot resolve
   "we" or "it". Name the project and the subject.
5. `[project-state] Today I finished the auth work, just now committed it.`
   Bad: relative time. "Today" and "just now" rot; dates belong in the
   text only when they are part of the fact.
6. `[preference] Always reply with terse answers and run the gate before
   committing.`
   Bad: a restated instruction from the skill or the system prompt, not a
   durable user fact. Probes have shown models saving exactly this.

## Good saves

One per type tag. Each is self-contained, starts with the tag, and names
project and subject.

1. `[decision] The loci e2e harness retries a failed flaky step 3 times
   before it marks the run failed (owner decision 2026-12-22).
   Context: docs/plan/2026-12-22-loci-skills-hooks.md section 5.5.`
2. `[preference] The user wants terse replies in pi sessions: answer
   first, no preamble, technical payload verbatim.
   Context: owner instruction 2026-12-18.`
3. `[ops-fact] The Lemonade embedding server listens on 127.0.0.1:13305;
   the mem-core preset lemonade-embed sends embeddings there.
   Context: verified with curl http://127.0.0.1:13305/v1/models 2026-12-22.`
4. `[project-state] loci segment LC.1 is merged: loci_recall returns
   excerpt, cos, topic, project and created_at per hit. Next rung: LS.1
   skills. Context: docs/plan/2026-12-22-loci-skills-hooks.md.`
5. `[how-to] In a nested loci worktree, run the gate with
   env -u DYNACONF_ACTIVE_PRESET or the backend fixture fails with
   KeyError 'lemonade-embed'. Context: verified 2026-12-22.`
6. `[hypothesis] The cosine 0.90 near-duplicate threshold may not separate
   corrections from paraphrases at larger sample sizes (one trial scored
   0.948 vs 0.949). Context: probe 2026-12-22, seven text pairs.`