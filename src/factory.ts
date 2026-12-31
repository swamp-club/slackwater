/**
 * Answering a software factory's approvals, apart from Slack and serve.
 *
 * The factory posts the question itself, with a button whose value is
 * `<approval> <kind>:<item>@<version>#<round>`. Whoever can post in the channel
 * can post such a button, so the message only says where to look. What a person
 * is shown, and what is sent back, is what the approval ledger says.
 */

/** One approval of one exact version. */
export interface Question {
  approval: string;
  /** exactly what is judged: `<kind>:<item>@<version>#<round>` */
  subject: string;
  kind: string;
  item: string;
}

export type Answer = "approved" | "rejected";

/** Why there is nothing to answer. */
export type Stop = "not_asked" | "other_version" | "no_such_approval" | "unreadable";

/** The two records the ledger keeps, and the behavior that keeps them. */
export const ledgerOf = (item: string) => `${item}-approval`;
export const REQUESTS = "requests-main";
export const SETTINGS = "settings-main";

const VALUE = /^([a-z][a-z0-9_]*) (([a-z][a-z0-9_]*):([^:@#\s]+)@[^@#\s]+#[1-9][0-9]*)$/;

/** The button's value, or undefined when it isn't one. */
export function parseQuestion(value: string): Question | undefined {
  const parts = VALUE.exec(value);
  if (!parts) return undefined;
  const [, approval, subject, kind, item] = parts;
  return { approval, subject, kind, item };
}

export const questionValue = (q: Question) => `${q.approval} ${q.subject}`;

/**
 * Whether the ledger is asking exactly this. Only the last subject of a kind
 * takes answers. When that is another version, this says so and doesn't name
 * it: nobody should approve a version other than the one they were shown.
 *
 * It can't tell whether the item was made again under the same name, or who may
 * answer. The ledger decides both when the answer arrives.
 */
export function checkQuestion(
  q: Question,
  requests: unknown,
  settings: unknown,
): { ok: true } | { ok: false; stop: Stop } {
  const stop = (why: Stop) => ({ ok: false as const, stop: why });
  const kinds = own(requests, "kinds");
  const approvals = own(own(settings, "settings"), "approvals");
  if (!isRecord(kinds) || !isRecord(approvals)) return stop("unreadable");
  const asked = own(kinds, q.kind);
  if (asked === undefined) return stop("not_asked");
  if (!Array.isArray(asked)) return stop("unreadable");
  if (asked.length === 0) return stop("not_asked");
  const subject = own(asked[asked.length - 1], "subject");
  if (typeof subject !== "string") return stop("unreadable");
  if (subject !== q.subject) return stop("other_version");
  if (!isRecord(own(own(approvals, q.kind), q.approval))) return stop("no_such_approval");
  return { ok: true };
}

/** A property of its own, so that a kind called `constructor` finds nothing. */
function own(value: unknown, key: string): unknown {
  return isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
