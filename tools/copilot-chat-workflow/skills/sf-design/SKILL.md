---
name: sf-design
description: "Sketch types, signatures, and deep module structure before coding ('architect this', 'design this'). Combines pstack's architect, Redesign from First Principles, Laziness Protocol, Model the Domain, Foundational Thinking, Minimize Reader Load, Boundary Discipline, and Type System Discipline with Matt Pocock's Deep Modules, Seams, Ports & Adapters, and Design It Twice."
---

# Architect & Codebase Design (`sf-design`)

Before writing code, trace every system the change touches, then **sketch two (or more) different shapes** for it (**types, signatures, module boundaries, and seam placement**).
- **`Seam` _(Michael Feathers)_** — a place where you can alter behavior without editing in that place; the *location* at which a module's interface lives. **Where to put the seam is its own design decision, distinct from what goes behind it** (vary where the seam sits across layers rather than comparing only "duplicate the entire stack" vs. "branch inside an inner function").
- **Contrast candidate shapes by `depth` (leverage at the interface), `locality` (where change concentrates), and `seam placement`**, and pick the one where:
  1. **`each piece of state has one owner`** — never duplicate state or error ownership in an inner function/module when an outer collaborator or shared container already owns it;
  2. **`each task has one way to do it`** — align types and signatures directly with existing repository mechanisms rather than introducing a parallel path;
  3. **`callers need to know least`** — hide complexity inside a **deep module** behind a small interface at a clean seam, and **pick the base a future maintainer can extend most easily without breaking invariants** (when two feel tied, prefer the cleaner boundary or smaller API, per the `Laziness Protocol`; if a genuine architectural trade-off remains that design principles alone cannot settle, present the comparison and your `(Recommended)` pick to the user via `sf-clarify`).

Redesign instead of patching if workarounds repeat. **Experience First:** When implementation convenience conflicts with user delight, choose delight. The user is whoever consumes the work. For a UI that is the end user. For a library or an internal API it is the colleague who imports it. The engineer who maintains the code next is a user too. Weigh their experience the same way, and explain impact from their perspective. For a large or contested design admitting multiple valid shapes, run parallel candidates per [DESIGN-IT-TWICE.md](DESIGN-IT-TWICE.md).

## 1. Redesign from First Principles

Apply when integrating a new requirement into an existing design. Don't bolt it onto the existing design—redesign as if the requirement had been a foundational assumption from the start:
- Read all affected files and understand the current design.
- Ask: *"if we were writing this from scratch with this new requirement, what would we build?"*
- **Propagate the change through every reference: types, docs, examples, rationale sections.**
- Think about the whole redesign, then deliver it incrementally while leaving existing consumers no worse than base.

This is the method for preserving option value when integrating changes into an existing design.

## 2. Laziness Protocol

Apply when refactoring, evaluating diff size, or tempted to add abstractions, layers, or signal threading. Bias toward deletion and the smallest change that solves the problem:
- **Consolidate decisions.** Do not repeat the same choice in several places. Put it behind one source of truth and pass the result as a simple flag.
- **Minimize the diff.** Make the smallest change that solves the problem. Fewer lines beat "elegant" boilerplate.

## 3. Foundational Thinking & Model the Domain (Choose Before Writing Logic)

Get the data shape right before writing logic. Define core types early, trace every access pattern, and DRY the structure, not every line. Before sharing state between actors, ask what happens if another actor modifies it concurrently; if the answer is not "nothing", isolate. **Separate Before Serializing Shared State:** When concurrent actors might write the same file, branch, key, or object, first ask whether they need one shared object or are publishing independent facts. Default to giving each actor its own file, key, branch, or state directory, and merge only where the state is read (apply the same isolation check before sharing one configuration, fixture, or state object across distinct variants or consumers). Scaffold first (shared types, tests, gates) after removing in-scope dead code.

Encode the domain in a data structure instead of scattering it across conditionals—the right structure makes invalid states unrepresentable and deletes branches:
- **A state machine over scattered booleans** — never track mutually exclusive phases with loose boolean flags that must stay in sync.
- **A table, registry, or discriminated union over branching** — when items or operations have distinct structural/behavioral variants, model each variant as its own union case carrying only its valid fields, and route via one thin dispatch table/match to cohesive per-variant units rather than multiplexing distinct shapes through `if/else` or `switch` cascades inside one monolithic function.
- **A typed model, reducer, or access-matched collection** — replace loose optional bags of parameters or repeated tuple/map assumptions across files, reach for a reducer instead of ad hoc mutations, and use an index, queue, or normalized collection where the access pattern calls for it.

Do not force indirection: **one adapter means a hypothetical seam; two adapters means a real one** (*don't introduce a seam unless something actually varies across it*—keep boring code when the shape is single-variant, clear, local, and unlikely to grow, but once a second variant or adapter exists, isolate at a real seam rather than bolting branches, hardcoded shortcuts, or extra parameters onto the first). **Stress-test candidate shapes with specific scenarios:** invent scenarios that probe unstated edge cases, repository cross-cutting contracts, and the next variant/consumer before locking the shape. The sign you skipped domain modeling: a feature that grows an `if/else` chain by another branch, or adds a second boolean that must stay in sync with the first.

## 4. Minimize Reader Load & Deep Modules

Reader load has two axes: **layers to trace between question and answer**, and **hidden/mutable state to hold in your head**. Guard both:
- **Deep modules over shallow wrappers.** A **Module** has one **Interface** (type signatures plus invariants, ordering constraints, error modes, required configuration, and performance characteristics—every fact a caller or test must know) at a **Seam**, satisfied by an **Adapter**. Aim for **Depth** (a lot of behavior behind a small interface -> **Leverage** for callers, **Locality** for maintainers). **Shallow module = large interface (many methods, complex params) + little implementation (just passes through) — avoid.** When designing an interface, ask: *Can I reduce the number of methods? Can I simplify the parameters? Can I hide more complexity inside?*
- **Collapse pass-through layers & The Deletion Test.** Inline one-caller wrappers and hypothetical single-implementation interfaces (*one adapter means a hypothetical seam; two adapters means a real one*—introduce a seam only where production vs local/test stand-in genuinely varies or repo DI conventions require it). Apply **The Deletion Test**: imagine deleting the module—if complexity vanishes, it was a pass-through wrapper; if complexity scatters across N callers, it earns its keep.
- **Shrink mutable state & apply the 30-second test.** Shrink state scope: returns over mutations, locals over fields, fields over module state, module state over globals. Derive instead of sync. Name an invariant once at the boundary, not in every consumer. **The 30-second test:** can a new reader answer *"where does X come from?"* and *"what can change X?"* in under 30 seconds? If not, cut layers or cut state.
- **Zero constructor pollution for tests.** The module's public interface is its test surface. Never expose internal helpers, clocks, mappers, or flags on existing production constructors just for unit tests.

## 5. Boundary Discipline & Type System Discipline

- **Boundary Discipline (Transport/DTO vs Domain).** Validate, narrow types, and handle errors where data crosses a system boundary (CLI args, config files, external APIs, network). Inside, trust the types: no re-validation and no redundant nil checks. **Parse raw data into domain types at the boundary, and keep transport/framework wire DTOs out of the public surface.** Keep business logic in pure functions and the outer shell thin. Apply two litmus tests: *Is this data crossing a boundary right now? If not, the validation is redundant. Can this be a pure function the shell just calls? If yes, extract it.*
- **Type System Discipline.** Make the compiler reject impossible states, mismatched primitives, and unhandled variants; brand semantic primitives that share a raw primitive type and validate once at creation; treat external data as untyped until parsed at the boundary; **derive types from authoritative schemas** instead of hand-rolling parallel ones.

## 6. Dependency Categories across Seams (see [DEEPENING.md](DEEPENING.md))

1. **In-process** — pure computation / in-memory state, no I/O. Merge and test through the interface directly; no adapter needed.
2. **Local-substitutable** — dependencies with fast local stand-ins. Keep the seam internal.
3. **Remote but owned (`Ports & Adapters`)** — internal/backend services across a network boundary. Define a **port** with dedicated per-operation methods; keep domain types inside the module and transport behind an **adapter** (reusing the repository's existing transport/mock infrastructure).
4. **True external (`Mock`)** — third-party or OS services you do not control. Inject as a port; tests provide a fake/mock adapter.
