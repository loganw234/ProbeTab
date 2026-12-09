# tools/

- [check.py](check.py) is the gate: the one command that says whether the
  repository still holds together. Its docstring lists the checks and their
  limits.
- [walk.mjs](walk.mjs) is the gate's `walk` check's driver: it drives the
  classroom screen by keyboard in a headless Chrome or Edge, over the DevTools
  protocol, and says where focus is and what the live regions say. The check
  builds, serves and starts the browser, and runs it; do not run it by hand.
- [generate.py](generate.py) makes the app's copies of the protocol folder's
  sources: `app/src/generated/labpro-facts.ts` from
  `protocol/labpro-facts.toml`, and `app/test/generated/fixtures.ts` from
  `protocol/fixtures/`. Run it after changing the facts or a fixture; `--check`
  writes nothing.
- [labpro_facts.py](labpro_facts.py) reads the facts file. It is the one place
  that decides which tables are facts, and Python tools read values through it.
- [traces.py](traces.py) defines the trace format: it reads, writes and checks
  traces.
- [bench/](bench/README.md) holds the tools for Phase 0's first contact with a
  LabPro:
  - the bench script, and the fake LabPro its tests run against;
  - the browser bench page's server, and the converter from its records to
    traces;
  - how to set them up;
  - [signal/](bench/signal/README.md): a square-wave program for an RP2040 or
    RP2350 board, the signal for the real-time rate ladder.

Its licence is the one the folder table in [README.md](../README.md) gives it.
