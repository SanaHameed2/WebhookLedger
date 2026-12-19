/**
 * Event lifecycle. Single source of truth for allowed transitions.
 * The DB enforces the same graph in a trigger (db/migrations), so a bug here
 * cannot silently corrupt state. Keep both in sync (an integration test in M3
 * compares them).
 */
export const EVENT_STATUSES = [
  "received",
  "queued",
  "processing",
  "retrying",
  "delivered",
  "dead",
] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

const TRANSITIONS: Readonly<Record<EventStatus, readonly EventStatus[]>> = {
  received: ["queued"],
  queued: ["processing"],
  processing: ["delivered", "retrying", "dead", "queued"], // queued: lease reaper requeue
  retrying: ["processing", "dead"],
  delivered: ["queued"], // replay only
  dead: ["queued"], // replay only
};

export function canTransition(from: EventStatus, to: EventStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export class InvalidTransitionError extends Error {
  readonly from: EventStatus;
  readonly to: EventStatus;
  constructor(from: EventStatus, to: EventStatus) {
    super(`Invalid event transition ${from} -> ${to}`);
    this.name = "InvalidTransitionError";
    this.from = from;
    this.to = to;
  }
}

export function assertTransition(from: EventStatus, to: EventStatus): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

export function allowedTransitions(from: EventStatus): readonly EventStatus[] {
  return TRANSITIONS[from];
}

export type ReplayDecision =
  | { ok: true; targetStatus: "queued" }
  | { ok: false; reason: "confirm_required" | "not_replayable" };

export function replayDecision(status: EventStatus, confirmDelivered: boolean): ReplayDecision {
  if (status === "dead") {
    return { ok: true, targetStatus: "queued" };
  }

  if (status === "delivered") {
    return confirmDelivered
      ? { ok: true, targetStatus: "queued" }
      : { ok: false, reason: "confirm_required" };
  }

  return { ok: false, reason: "not_replayable" };
}