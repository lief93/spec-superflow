---
name: sf-design
description: "Sketch types, signatures, and deep module structure before coding ('architect this', 'design this'). Traces every touched system, compares two candidate shapes (Design It Twice), models illegal states out of existence, and places clean test seams without constructor pollution."
---

# Design & Deep Modules (`sf-design`)

Before writing code, trace every system the change touches, then sketch **two different shapes** for it (types, signatures, module boundaries) and pick the one where each piece of state has one owner, each task has one way to do it, and callers need to know least. Plug into existing repository infrastructure (DI, environment/mock pipelines, routing, error types) rather than inventing parallel mechanisms, and keep existing legacy callers backward-compatible.

Design **deep modules**: a lot of behaviour behind a small interface, placed at a clean seam, testable through that interface. The aim is leverage for callers, locality for maintainers, and testability without constructor pollution.

## Glossary

**Module** — anything with an interface and an implementation (a function, class, package, or slice).

**Interface** — everything a caller must know to use the module correctly: the type signature, invariants, ordering constraints, error modes, and required configuration.

**Depth** — leverage at the interface: the amount of behaviour a caller (or test) can exercise per unit of interface they have to learn. A module is **deep** when rich domain behaviour sits behind a small interface, **shallow** when the interface is nearly as complex as the implementation.

**Seam** _(Michael Feathers)_ — a place where you can alter behaviour without editing in that place; the location at which a module's interface lives.

**Adapter** — a concrete thing that satisfies an interface at a seam.

## Principles

- **Depth is a property of the interface, not the implementation.** Do not expose internal helpers, clocks, mappers, or flags on existing production constructors just so tests can mock them.
- **Make illegal states unrepresentable.** Replace `>= 2` synchronized boolean status flags with an explicit discriminated union / sealed state machine, and repeated `switch`/`if` cascades over the same type with polymorphism or a typed dispatch table.
- **The deletion test.** Imagine deleting a proposed class/interface. If complexity vanishes, it was a pass-through Middle Man. If complexity reappears across callers, it earns its keep.
- **The interface is the test surface.** Callers and tests cross the same seam.
- **One adapter means a hypothetical seam. Two adapters means a real one.** Don't introduce a single-implementation `IXxx` interface unless the repository's existing DI convention mandates it or at least two real adapters exist.

## Going deeper

- **Deepening a cluster given its dependencies** — see [DEEPENING.md](DEEPENING.md): dependency categories and seam discipline.
- **Exploring alternative interfaces** — see [DESIGN-IT-TWICE.md](DESIGN-IT-TWICE.md): compare alternative module interfaces on depth, locality, and seam placement.
