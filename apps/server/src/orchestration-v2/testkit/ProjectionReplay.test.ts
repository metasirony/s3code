import { assert, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as EventStore from "../EventStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProjectionReplay from "./ProjectionReplay.ts";

const layer = ProjectionReplay.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
  Layer.provideMerge(Sqlite.layerMemory),
);

it.layer(layer)("ProjectionReplay Skills", (it) => {
  it.effect("rebuilds observations and ancestor credits idempotently from the event log", () =>
    Effect.gen(function* () {
      const events = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const replay = yield* ProjectionReplay.ProjectionReplay;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2026-11-26T00:00:00.000Z");
      const threadId = ThreadId.make("skills-replay");
      const runId = RunId.make("skills-run");
      const providerTurnId = ProviderTurnId.make("skills-turn");
      const instanceId = ProviderInstanceId.make("codex");
      const observed: OrchestrationV2DomainEvent = {
        id: EventId.make("skill-observed"),
        type: "skill-invocation.observed",
        threadId,
        occurredAt: now,
        payload: {
          id: "skill-invocation",
          threadId,
          runId,
          providerTurnId,
          messageId: null,
          turnItemId: null,
          nativeItemId: null,
          occurrence: 0,
          source: "agent_observed",
          skill: {
            key: "repo:/skills/review/SKILL.md",
            name: "review",
            path: "/skills/review/SKILL.md",
            scope: "repo",
            pluginId: null,
          },
          observedAt: DateTime.formatIso(now),
          nativeAncestry: [
            {
              threadId: ThreadId.make("parent-thread"),
              runId: RunId.make("parent-run"),
              providerTurnId: ProviderTurnId.make("parent-turn"),
              subagentId: NodeId.make("native-subagent"),
            },
          ],
        },
      };
      const stored = yield* events.append({
        events: [
          {
            id: EventId.make("thread-created"),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: {
              id: threadId,
              projectId: ProjectId.make("skills-project"),
              title: "Skills replay",
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "gpt-5.4" },
              createdBy: "user",
              creationSource: "web",
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              deletedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
            },
          },
          observed,
          { ...observed, id: EventId.make("skill-redelivered") },
        ],
      });
      for (const entry of stored) yield* projections.apply(entry.event);
      const read = Effect.gen(function* () {
        return {
          invocations:
            yield* sql`SELECT invocation_id, thread_id, run_id, skill_key, source, payload_json
            FROM orchestration_v2_skill_invocations ORDER BY invocation_id`,
          credits: yield* sql`SELECT * FROM orchestration_v2_skill_invocation_credits
            ORDER BY invocation_id, scope_thread_id, scope_run_id`,
        };
      });
      const before = yield* read;
      assert.equal(before.invocations.length, 1);
      assert.equal(before.credits.length, 2);
      // Rebuild must replace stale state rather than deduplicate against old observations.
      yield* sql`UPDATE orchestration_v2_skill_invocations SET source = 'user_requested'`;
      yield* sql`DELETE FROM orchestration_v2_skill_invocation_credits`;
      assert.isTrue((yield* replay.rebuild).valid);
      assert.deepEqual(yield* read, before);
      assert.isTrue((yield* replay.rebuild).valid);
      assert.deepEqual(yield* read, before);
    }),
  );
});
