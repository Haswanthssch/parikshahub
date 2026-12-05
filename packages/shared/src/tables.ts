// Re-exported into each service's drizzle schema so drizzle-kit generates the outbox/inbox migrations.
export { outbox } from "./outbox.js";
export { inbox } from "./inbox.js";
