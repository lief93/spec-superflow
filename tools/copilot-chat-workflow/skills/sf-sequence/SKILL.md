---
name: sf-sequence
description: "Sequence multi-step work, commits, and stacked PRs into small verifiable units ('sequence verifiable units'). Each unit ends in a runnable check, verifies green before the next starts, and orders commits so the sequence proves itself to a reviewer."
---

# Sequence Work into Verifiable Units (`sf-sequence`)

Order work as small units that each end in a state you can check, and do not advance until the current one is green.

In a sweep, migration, or multi-step feature, each unit is a bracket: known-good state, one change, run the check, proceed. Run the per-unit check even when a tool does the edits.

Deliver in the order that proves the work: the failing test first, then the fix. Core types and scaffold before the feature. The baseline before the treatment. Each commit lands on its own.
