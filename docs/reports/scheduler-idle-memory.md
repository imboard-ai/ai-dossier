# Scheduler idle memory (#1288)

On Linux with Node 24.22.1, the engine and tick worker each parsed the entire
journal on every idle tick. Tracing reads of `events.jsonl` in both isolates
identified two callers. The worker built a set for rare missing dispatch
profiles. The engine reversed the event list repeatedly to find recent upgrade
decisions. Deferring the first lookup and folding new journal bytes into four
upgrade records eliminated repeated whole-file reads. The
first tick scans the existing journal in 64 KiB chunks. Later ticks read
appends, restarting the scan after rotation or detected truncation.

## Measurements

I ran the compiled CLI with a disposable home, an empty queue, a stub gh and
network fetch disabled. The journal contained 522,000 copies of a 140-byte
UTF-8 tick record (73,080,000 bytes). I sampled `process.memoryUsage()` at
startup and at each continuous tick log, before the main thread's upgrade
check. RSS covers the whole process. Heap used covers the main isolate.

| Idle tick | Baseline RSS (MiB) | Baseline heap used (MiB) | Fixed RSS (MiB) | Fixed heap used (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Startup | 41 | 4 | 41 | 4 |
| 1 | 514 | 27 | 134 | 27 |
| 2 | 981 | 338 | 156 | 27 |
| 24 | 1,458 | 651 | 166 | 31 |
| 60 | — | — | 166 | 35 |
| 120 | — | — | 113 | 24 |

The baseline fluctuated around a high plateau as the same history was
allocated and collected. The fixed run peaked at 166 MiB sampled. This
experiment cannot rule out other leaks over longer periods or under load.

## Checking a deployment

Compare the RSS on continuous human-readable ticks with `ps -o rss= -p <MainPID>`
(KiB). Compare service memory separately with `systemctl --user show
dossier-sched-<project>.service -p MemoryCurrent -p MemoryHigh -p MemoryMax`.
Use the unit upgrade instructions in the [CLI guide](../../cli/README.md).

To exercise dispatch on a Linux host with a running user manager, build the
workspaces and run the following from the repository root.

```sh
(cd cli && DOSSIER_TEST_SYSTEMD=1 ../node_modules/.bin/vitest run src/__tests__/sched-service.test.ts)
```

A disposable user service showed memory.high of 402653184 and memory.max of
805306368 bytes. A test episode ran in a sibling scope under app.slice and
retained its PID, process group, stdin and literal arguments.
