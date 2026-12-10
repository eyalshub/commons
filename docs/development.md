# How Commons is built

Commons is built in small, reviewed stages. Every piece of code has a spec it answers to, a plan it follows, tests that pin it down, an independent review, and a module page that says what it does and where it stops. This page is the method; [`architecture.md`](architecture.md) is the system it produced.

## From need to merge

```mermaid
flowchart LR
  U[Real use<br/>dashboard data] --> S[Spec<br/>what and why]
  S --> P[Plan<br/>tasks, tests, names]
  P --> B[Stage<br/>build test-first]
  B --> D[Module page]
  D --> R{Independent<br/>review}
  R -- changes required --> B
  R -- approved --> M[Merge]
  M --> U
```

1. **Need.** A milestone starts from something seen in real use: a cost on the Cost page, an error on the Errors page, a gap in daily chat. A place on a list is not enough.
2. **Spec.** What the change must do and why, its rules, and what is out of scope.
3. **Plan.** The spec cut into tasks. Each task names its files, its exported names, the tests it adds and its commit message.
4. **Stage.** A group of tasks built in a fresh, focused session that touches only its own files. Test first; one commit per task.
5. **Module page.** Before the stage closes, its module page in [`modules/`](modules/) is written or updated.
6. **Review.** A reviewer that did not write the code reads only the diff, the spec, the plan and the module page, and returns *approved* or *changes required* with findings. It checks, in order: fidelity to the plan, the spec's rules, correctness, leanness, and that the module page matches the code. After two rounds without approval, the owner decides.
7. **Measure.** A stage that changes behaviour shows a before/after `commons baseline diff`.

## Module pages

One page per module in [`modules/`](modules/), six sections, all required:

1. **What it does,** in three lines.
2. **What it exports and who uses it:** signatures, not code.
3. **Decisions not in the plan, and why.**
4. **How to test:** the command, and what a passing run prints.
5. **Known limits:** shortcuts, what is not handled, when it breaks. Never empty.
6. **What the next stage needs to know.**

## Rules

- **Three checks before every commit:** `npm test`, `npm run typecheck`, `npm run check`.
- **Tests never call the network or a paid API.** Recorded traffic in `fixtures/` is replayed through the real server against a mock provider. Every fixture is invented for this repository.
- **Two runtime dependencies,** `zod` and `yaml`. The dashboard's Preact and htm are vendored in `ui/vendor/` with their licences. Anything new needs a plan change.
- **Keys and live config never enter the repository.** `commons.yaml` and `.env` are gitignored; keys are referenced as `$NAME`.
- **Private material stays out.** `npm run check` fails on any file that mentions it.
- **The daily setup is never a test bed.** Smokes and experiments use their own containers and ports, never `deploy/chat-uis/` or its running services.
- **Paid checks are approved first.** Any live smoke that spends money states its cost limit and waits for the owner's approval.
- **One change, one track.** Files are staged by name; a commit carries one topic.
