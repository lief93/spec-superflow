---
name: sf-design
description: "Sketch types, signatures, and deep module structure before coding ('architect this', 'design this'). Combines Matt Pocock's codebase-design (Deep Modules, Seams, Ports & Adapters, Design It Twice) with pstack's Laziness Protocol, architect, Model the Domain, Boundary Discipline, and Type System Discipline."
---

# Architect & Codebase Design (`sf-design`)

Before writing code, trace every system the change touches, then sketch **two different shapes** for it (types, signatures, module seams) and pick the one where each piece of state has one owner, each task has one way to do it, and callers need to know least. Redesign instead of patching if workarounds repeat.

Design **deep modules**: a lot of behaviour behind a small interface, placed at a clean seam, testable through that interface. Use this language and these principles wherever code is being designed or restructured. The aim is leverage for callers, locality for maintainers, and testability for everyone.

## Laziness Protocol (Apply First)

Apply when sizing a diff, refactoring, or tempted to add abstractions, override layers, or signal threading. Bias toward deletion and the smallest change that solves the problem:

- **Consolidate decisions.** Do not repeat the same choice in several places or fork parallel copies of an authoritative config, schema, or file. Put the decision behind **one source of truth** and pass the result cleanly.
- **Minimize the diff.** Make the smallest change that solves the problem. Fewer lines beat "elegant" boilerplate, unrequested override pipelines, or speculative indirection.
- **No speculative flags or fence-widening on shared base code.** Design for requested usage, not speculative edge cases: add no unrequested validators, compatibility switches, or per-caller boolean flags onto shared repository helpers/infrastructure. If shared base code has a pre-existing limitation outside the ticket's scope that sibling callers already live with, reuse the existing convention as-is and report the pre-existing base observation in one line rather than widening the fence.

## Glossary

Use these terms exactly — don't substitute "component," "service," "API," or "boundary." Consistent language is the whole point.

**Module** — anything with an interface and an implementation. Deliberately scale-agnostic: a function, class, package, or tier-spanning slice. _Avoid_: unit, component, service.

**Interface** — everything a caller must know to use the module correctly: the type signature, but also invariants, ordering constraints, error modes, required configuration, and performance characteristics. _Avoid_: API, signature (too narrow — they refer only to the type-level surface).

**Implementation** — what's inside a module, its body of code. Distinct from **Adapter**: a thing can be a small adapter with a large implementation (a Postgres repo) or a large adapter with a small implementation (an in-memory fake). Reach for "adapter" when the seam is the topic; "implementation" otherwise.

**Depth** — leverage at the interface: the amount of behaviour a caller (or test) can exercise per unit of interface they have to learn. A module is **deep** when a large amount of behaviour sits behind a small interface, **shallow** when the interface is nearly as complex as the implementation.

**Seam** _(Michael Feathers)_ — a place where you can alter behaviour without editing in that place; the *location* at which a module's interface lives. Where to put the seam is its own design decision, distinct from what goes behind it. _Avoid_: boundary (overloaded with DDD's bounded context).

**Adapter** — a concrete thing that satisfies an interface at a seam. Describes *role* (what slot it fills), not substance (what's inside).

**Leverage** — what callers get from depth: more capability per unit of interface they learn. One implementation pays back across N call sites and M tests.

**Locality** — what maintainers get from depth: change, bugs, knowledge, and verification concentrate in one place rather than spreading across callers. Fix once, fixed everywhere.

## Deep vs shallow

**Deep module** = small interface + lots of implementation:

```
┌─────────────────────┐
│   Small Interface   │  ← Few methods, simple params
├─────────────────────┤
│                     │
│  Deep Implementation│  ← Complex logic hidden
│                     │
└─────────────────────┘
```

**Shallow module** = large interface + little implementation (avoid):

```
┌─────────────────────────────────┐
│       Large Interface           │  ← Many methods, complex params
├─────────────────────────────────┤
│  Thin Implementation            │  ← Just passes through
└─────────────────────────────────┘
```

When designing an interface, ask:

- Can I reduce the number of methods?
- Can I simplify the parameters?
- Can I hide more complexity inside?

## Principles

- **Depth is a property of the interface, not the implementation.** A deep module can be internally composed of small, mockable, swappable parts — they just aren't part of the interface. A module can have **internal seams** (private to its implementation, used by its own tests) as well as the **external seam** at its interface. Don't expose internal seams on existing production constructors just because tests use them.
- **The deletion test.** Imagine deleting the module. If complexity vanishes, it was a pass-through. If complexity reappears across N callers, it was earning its keep.
- **The interface is the test surface.** Callers and tests cross the same seam. If you want to test *past* the interface, the module is probably the wrong shape.
- **One adapter means a hypothetical seam. Two adapters means a real one.** Don't introduce a seam unless something actually varies across it (typically production transport + test/local stand-in, or an explicit DI convention mandated by the repository).

## Model the Domain, Boundary Discipline & Type System Discipline

### 1. Model the Domain
Encode the domain in a data structure instead of scattering it across conditionals. The right structure makes invalid states unrepresentable and deletes branches.

Reach for a state machine instead of scattered booleans or phase checks, a typed model instead of loose parameters, a map, registry, or discriminated union instead of branching spread across files, a reducer instead of ad hoc mutations, and an index, queue, or normalized collection where the access pattern calls for it.

Do not force it. Keep boring code when the shape is clear, local, and unlikely to grow, and distrust an abstraction that adds indirection without removing branches or invalid states. The sign that you skipped this: a feature that grows an `if/else` chain by one more branch, or a second boolean that must stay in sync with the first.

### 2. Boundary Discipline (Transport/DTO vs Domain)
Validate, narrow types, and handle errors where data crosses a system boundary (CLI args, config files, external APIs, network). Inside, trust the types: no re-validation and no redundant nil checks. **Parse raw data into domain types at the boundary, and keep transport and framework types (wire DTOs) out of the public surface.** Business logic lives in pure functions with no framework dependencies. The shell that calls them is thin.

Two tests: *Is this data crossing a boundary right now?* If not, the validation is redundant. *Can this be a pure function the shell just calls?* If yes, extract it.

### 3. Type System Discipline
Make the compiler reject impossible states, mismatched primitives, and unhandled variants:

- **Brand semantic primitives.** If two arguments share a primitive type but mean different things, give each its own type. Validate once at creation.
- **External data is untyped until parsed.** JSON, RPC payloads, CLI args, config, environment variables, and database rows go through a parse function at the boundary that returns the typed model.
- **Derive types from authoritative schemas.** When a schema file owns a shape, derive the type from it instead of hand-rolling a parallel one.

### 4. Dependency Categories across Seams (see [DEEPENING.md](DEEPENING.md))
Classify every dependency before placing a seam:

1. **In-process** — pure computation, in-memory state, no I/O. Merge and test through the interface directly; no adapter needed.
2. **Local-substitutable** — dependencies with local stand-ins (in-memory DB, local file stand-in). Keep the seam internal.
3. **Remote but owned (Ports & Adapters)** — your own services across a network boundary (microservices, internal backend APIs). Define a **port** (interface) with dedicated per-operation methods at the seam. The deep module owns the domain types and logic; transport sits behind an **adapter** (e.g., local/mock stand-in adapter vs production HTTP/RPC adapter, reusing the repository's existing transport/mock infrastructure).
4. **True external (Mock)** — third-party or OS services you don't control. Inject as a port; tests provide a mock/fake adapter.

## Designing for testability

Good interfaces make testing natural:

1. **Accept external boundary dependencies at the seam, don't hardwire them inside business logic** (while preserving existing legacy caller constructors cleanly).
2. **Return results, don't produce hidden side effects.** Pure inputs -> typed result values.
3. **Small surface area.** Fewer methods = fewer tests needed. Fewer params = simpler test setup.

## Relationships

- A **Module** has exactly one **Interface** (the surface it presents to callers and tests).
- **Depth** is a property of a **Module**, measured against its **Interface**.
- A **Seam** is where a **Module**'s **Interface** lives.
- An **Adapter** sits at a **Seam** and satisfies the **Interface**.
- **Depth** produces **Leverage** for callers and **Locality** for maintainers.

## Rejected framings

- **Depth as ratio of implementation-lines to interface-lines** (Ousterhout): rewards padding the implementation. We use depth-as-leverage instead.
- **"Interface" as the TypeScript `interface` keyword or a class's public methods**: too narrow — interface here includes every fact a caller must know.
- **"Boundary"**: overloaded with DDD's bounded context. Say **seam** or **interface** for module design, and reserve **system boundary** strictly for external wire/process edges (CLI, network, DB, config).

## Going deeper

- **Deepening a cluster given its dependencies** — see [DEEPENING.md](DEEPENING.md): dependency categories, seam discipline, and replace-don't-layer testing.
- **Exploring alternative interfaces** — see [DESIGN-IT-TWICE.md](DESIGN-IT-TWICE.md): compare alternative module interfaces on depth, locality, and seam placement.
