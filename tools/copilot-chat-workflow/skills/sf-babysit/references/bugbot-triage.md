# Review Bot & Reviewer Thread Triage

Use this reference when `sf-babysit` handles review-automation (Bugbot, Sonar, Lint/Security bots) or human review threads. The goal is not to ignore review bots by default—the goal is to stop treating every automated comment as a required code change while never missing a real bug.

## Decision Rubric

Classify each unresolved thread empirically against the current branch tip before acting:

- **`fix`**: The comment identifies a plausible correctness, lifecycle, race, idempotency, contract-drift, test, lint, or shipped-behavior defect caused by this PR. Fix it in a clean commit, push **before** replying, then reply with the commit SHA and resolve the thread if permitted.
- **`dismiss`**: The comment matches a verifiable low-risk noisy pattern, and current code or a test run proves the concern does not need a code change. Reply with a concise concrete disproof (`file:line` or passing test output) and resolve the thread if permitted.
- **`ask`**: The comment is novel, high-severity, security/privacy/auth/billing/data-related, schema/migration-related, or involves an ambiguous product tradeoff. Stop and ask the user via `sf-clarify` instead of guessing.

When in doubt, ask. Skipping a noisy style comment is cheap; skipping a real data, auth, or contract bug is not.

## Verified Dismissal Patterns

1. **Intentional UI or Design-System Visual Changes:**
   - *Skip when:* The PR description, screenshots, Figma spec, or nearby code makes the visual change explicit, and the bot is merely restating that a visual default changed.
   - *Do not skip when:* The comment points to accessibility, focus visibility, color contrast, or an unintended shared component API contract change.
2. **Existing Framework or Shared Container Invariant Covers the Warning:**
   - *Skip when:* The concern is already guaranteed by a shared screen container, framework contract, type invariant, or single source of truth visible in the diff or nearby code.
   - *Do not skip when:* The invariant is assumed rather than enforced, or crosses async/state boundaries where values can diverge.
3. **Stale Finding Already Fixed in a Later Commit on the Same PR:**
   - *Skip when:* A review ran against an earlier commit and the current PR tip already includes that exact guard/fix (verified at `file:line` with passing tests).
4. **Widening a Deliberately Narrow Error Condition Would Mask the Real Error:**
   - *Skip when:* The comment asks to broaden a narrow error/fallback condition (e.g. missing binary `ENOENT` vs failed operation) into a catch-all that would hide legitimate runtime/auth failures.
5. **Contract-Test or Snapshot Drift Claims — Run the Test First:**
   - *Verify first:* Never guess; run the cited test or check on the PR tip. A red run proves `fix`; a green run gives concrete disproof for `dismiss`.

## Ask by Default (Never Auto-Dismiss)

- Security, privacy, auth, billing, data-retention, and permission-boundary findings.
- Database migration, wire-schema, concurrency, and cross-system contract findings.
- Product or UX behavior tradeoffs not settled by the originating Jira/spec.
