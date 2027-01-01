import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// T5 Code: first shipped as fork migration 136; renumbered after upstream's migrations. Databases
// that ran it as 136 already have the column, so it is added only when missing.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(scheduled_tasks)`;
  if (columns.some((column) => column.name === "agent_id")) return;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN agent_id TEXT`;
});
