# Execution invariants

Run `bun run test:models` after installing the workspace dependencies. The server CI job runs the same command. A failing invariant prints the sequence of actions that reached the invalid state. Replay those actions in a service test before changing production code.

## Schedule placement

A schedule backed by an agent's disk must always read from that same agent. The model imports the production repository compatibility predicate and checks the resulting placement independently.

The search covers two remote agents, one filesystem source, one optional schedule, and one pending filesystem preflight. While the preflight waits, another request can save or delete a schedule or complete a move. A preflight targeting the original agent represents a path edit. Its result must be discarded if the source has since moved.

Each action is atomic. In particular, the model assumes that schedule placement validation and insertion share a transaction, and that move validation and the source update share another. Keep these boundaries aligned with [schedule writes](../app/server/modules/backups/schedule-writes.ts) and [filesystem updates](../app/server/modules/volumes/volume.service.ts). Split an action if a change lets another writer commit between its read and write.

The [placement matrix](../app/server/execution/__tests__/placement-matrix.test.ts) exercises the full planner across capability combinations, repository backends, machine pairs, source kinds and organization ownership. The [filesystem lifecycle tests](../app/server/modules/volumes/__tests__/volumes.service.trusted-source-lifecycle.test.ts) pause preflight, exercise both write orders and check that planning runs inside SQLite transactions.

## Connections and dispatch

[Agent connections](agent-connections.tla.ts) separates publishing a replacement, retiring the old connection, starting its successor, persisting readiness, admitting a command, sending it and receiving a reply. It covers two sockets and one outstanding command. The replacement must wait for the old disconnect callback because disconnect events cancel runs by agent ID. The [controller tests](../app/server/modules/agents/__tests__/controller-runtime.test.ts) also hold that callback open while a third socket replaces the second.

The registry and Effect queues are modeled by hand. The fence applies when accepting work. A later fence does not retract frames already admitted to the outbound queue. This model does not check wire delivery after revocation, queue saturation or network timing.

[Dispatch isolation](dispatch-isolation.tla.ts) prepares a request before looking up the current connection. It can disconnect and register another tenant or change runtime availability before admission. It calls the [production permission functions](../app/server/execution/machine-permissions.ts) for tenant ownership, backup, restore and local repository access. The model keeps an unrelated authorized root available and varies the selected root, disk and sandbox. The [permission matrix](../app/server/execution/__tests__/machine-permissions.test.ts) also varies backup and restore independently. [Task store tests](../app/server/modules/tasks/__tests__/tasks.store.test.ts) exercise async organization context and tenant-scoped updates with identical resource IDs.

## Scheduled work

[Schedule polling](schedule-poll.tla.ts) separates selection, validation and starting a job. During either gap a manual backup can advance the schedule. The model freezes time between two cron slots and calls [isBackupDue](../app/server/modules/backups/backup-timing.ts) at selection and admission. The [service tests](../app/server/modules/backups/__tests__/backups.service.execution.test.ts) replay a stale poll and a timing edit during validation. Keep the final database read and task registration synchronous within one controller.

[Backup lifecycle](backup-lifecycle.tla.ts) covers two unique jobs on one schedule with one retry available. It calls the production timing function for terminal transitions and compares its decision with the expected retry budget, including a policy edit during execution. A cancellation request can race with successful completion. Confirmed terminal results must remain final. Reconciliation releases an interrupted job and makes only scheduled work without a cancellation request immediately due again.

The model collapses the wait until a retry becomes due and assumes startup reconciliation runs. It does not establish exactly-once execution across hosts or automatic restart. See the [timing](../app/server/modules/backups/__tests__/backup-timing.test.ts), [late event](../app/server/modules/agents/__tests__/agents-manager.events.test.ts), [runtime reload](../app/server/modules/agents/__tests__/agents-manager.lifecycle.test.ts) and [startup](../app/server/modules/lifecycle/__tests__/startup.test.ts) tests.

## Repository locks

[Repository locks](repository-locks.tla.ts) tracks two callers independently of their database rows. A failed immediate acquisition can be followed by another request before the waiter is inserted. The [production policy](../app/server/core/repository-lock-policy.ts) chooses which waiters are promoted together. A promoted reader can be cancelled or miss a renewal before it observes the lock. Cleanup removes the waiter before releasing any promoted lock. The model abstracts normal and exceptional exits as cleanup.

A writer on B competes with an exclusive request for A and B. Acquisition assumes one transaction. The [mutex tests](../app/server/core/__tests__/repository-mutex.test.ts) force the second insert to fail and check rollback of the first. They also cover cancellation, stale release, heartbeat delays and reverse acquisition order. The model collapses successful batch cleanup and excludes cross-process lease expiry, fairness and unbounded waiting.

## Maintaining the checks

Run `bun run test:server` for implementation coverage. A shared predicate can detect a policy regression even if the model stays unchanged. A caller that skips the predicate or changes a transaction boundary needs an implementation test. Review the modeled steps whenever adding a suspension point or moving a check.

To test sensitivity, change a temporary copy of a production predicate and point its model at that copy. For example, allow an exclusive lock while a reader is active and check that `exclusion` fails. A successful run only covers the modeled inputs and action orderings.
