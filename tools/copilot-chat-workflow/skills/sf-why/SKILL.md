---
name: sf-why
description: "Answer 'why does X work this way', 'why was this guard or threshold added', design rationale, or regression history from Git commits and PR records rather than guessing from code. Use sf-how for current runtime behavior."
---

# Why (`sf-why`)

Answer from the record of the current `HEAD` checkout, not guesses from code: read the ancestor commits and PR discussions (`git log HEAD -p -- <path>`, `git log HEAD -S "<symbol>"`, `git blame HEAD -- <path>`) that introduced the target and each change reachable from `HEAD`, and other linked sources if the trail is thin. Never query `git log --all`, `git reflog`, stashes, or other branches outside `HEAD` unless the user explicitly names another branch to compare. Cite what the authors wrote, mark your own inferences as inferences, and say what the record does not answer.
