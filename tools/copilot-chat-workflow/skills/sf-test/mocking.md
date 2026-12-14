# When to Mock

Mock or fake at **true external system boundaries** only:
- External network / RPC APIs
- Databases / file systems (prefer in-memory stand-ins or the repository's existing fake pattern)
- System clock / randomness

Don't mock:
- Your own domain classes, state models, or reducers
- Internal collaborators
- The class/ViewModel under test itself
