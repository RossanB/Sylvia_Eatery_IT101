import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const outbox = sqliteTable("outbox", {
  eventId: text("event_id").primaryKey(),
  operationId: text("operation_id").notNull(),
  deviceSeq: integer("device_seq").notNull(),
  eventType: text("event_type").notNull(),
  payload: text("payload").notNull(),
  status: text("status").notNull(),
});
