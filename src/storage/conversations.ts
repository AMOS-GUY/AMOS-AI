import { z } from "zod";
import { type ConversationId, isId, newId } from "../core/ids.ts";
import { parseRow, type StoreContext, timestamp } from "./context.ts";

/** A conversation groups the tasks (one per user message, ADR-023) and their messages. */
export interface ConversationRecord {
  readonly id: ConversationId;
  readonly createdAt: string;
}

const conversationRow = z
  .object({
    id: z.custom<ConversationId>((v) => isId("conversation", v)),
    created_at: z.string(),
  })
  .transform((r): ConversationRecord => ({ id: r.id, createdAt: r.created_at }));

export function createConversation(ctx: StoreContext): ConversationId {
  const id = newId("conversation");
  ctx.db
    .prepare("INSERT INTO conversations (id, created_at) VALUES (?, ?)")
    .run(id, timestamp(ctx));
  return id;
}

export function getConversation(
  ctx: StoreContext,
  id: ConversationId,
): ConversationRecord | undefined {
  const row = ctx.db.prepare("SELECT id, created_at FROM conversations WHERE id = ?").get(id);
  return row === undefined ? undefined : parseRow(conversationRow, row, "conversation");
}
