/** Slackwater with a stand-in for serve and one for Slack, and a clock that tests move. */

import { assert, assertEquals } from "@std/assert";
import { type SlackApi, Slackwater } from "../src/app.ts";
import { parseCommands } from "../src/commands.ts";
import type { Message } from "../src/messages.ts";
import { Secret, ServeClient } from "../src/serve/client.ts";
import { type LinkRecord, MemoryStore } from "../src/store.ts";
import { TokenKeeper } from "../src/tokens.ts";
import {
  ACCESS_TOKEN,
  ALL_SECRETS,
  CONSENT_URL,
  CREDENTIAL,
  MockServe,
  REFRESH_TOKEN,
} from "./mock_serve.ts";

export const TEAM = "T0001";
export const PAT = { teamId: TEAM, userId: "U0001" };
export const NOW = Date.parse("2026-11-09T20:00:00.000Z");

export const COMMANDS = parseCommands(`
ceiling:
  - actions: [run, read, approve]
    resource: "workflow:scale-web"
commands:
  - command: /scale-web
    workflow: scale-web
    title: Scale the web tier
    description: Change how many web servers are running
    fields:
      - name: environment
        label: Environment
        type: select
        options: [staging, production]
      - name: count
        label: How many servers
        type: number
        min: 1
        max: 6
      - name: reason
        label: Why
        required: false
  - command: /quiet-thing
    workflow: quiet-thing
    description: Something only the starter should see
    report: dm
`);

export interface Sent {
  kind: "post" | "update" | "ephemeral" | "respond" | "view" | "view_update";
  channel?: string;
  user?: string;
  message: Message | Record<string, unknown>;
}

export class FakeSlack implements SlackApi {
  sent: Sent[] = [];
  failPostIn = new Set<string>();
  /** the person closed the form */
  closed = false;
  #ts = 0;
  postMessage(channel: string, message: Message) {
    if (this.failPostIn.has(channel)) return Promise.reject(new Error("not_in_channel"));
    this.sent.push({ kind: "post", channel, message });
    return Promise.resolve({
      channel: channel.startsWith("U") ? "D0001" : channel,
      ts: `${++this.#ts}`,
    });
  }
  update(channel: string, _ts: string, message: Message) {
    this.sent.push({ kind: "update", channel, message });
    return Promise.resolve();
  }
  postEphemeral(channel: string, user: string, message: Message) {
    this.sent.push({ kind: "ephemeral", channel, user, message });
    return Promise.resolve();
  }
  openView(_triggerId: string, view: Record<string, unknown>) {
    this.sent.push({ kind: "view", message: view });
    return Promise.resolve(`V${++this.#ts}`);
  }
  updateView(viewId: string, view: Record<string, unknown>) {
    if (this.closed) return Promise.reject(new Error("not_found"));
    this.sent.push({ kind: "view_update", channel: viewId, message: view });
    return Promise.resolve();
  }
  userInfo(_userId: string) {
    return Promise.resolve({ display: "Pat", email: "pat@example.com", isBot: false });
  }
  of(kind: Sent["kind"]) {
    return this.sent.filter((s) => s.kind === kind);
  }
  texts(kind?: Sent["kind"]) {
    return this.sent.filter((s) => !kind || s.kind === kind).map((s) => JSON.stringify(s.message));
  }
}

export async function harness(
  fn: (h: {
    serve: MockServe;
    slack: FakeSlack;
    store: MemoryStore;
    app: Slackwater;
    logs: string[];
    clock: { now: number };
    respond: (m: Message) => Promise<void>;
    responses: Message[];
  }) => Promise<void>,
  commands = COMMANDS,
) {
  const serve = new MockServe();
  const slack = new FakeSlack();
  const store = new MemoryStore();
  const logs: string[] = [];
  const clock = { now: NOW };
  const client = new ServeClient({
    baseUrl: serve.url,
    credential: new Secret(CREDENTIAL),
    timeoutMs: 1_000,
  });
  const app = new Slackwater({
    slack,
    serve: client,
    store,
    tokens: new TokenKeeper(client, store, () => clock.now),
    commands,
    teamId: TEAM,
    workspaceName: "Test workspace",
    log: (event, fields) => logs.push(JSON.stringify({ event, ...fields })),
    now: () => clock.now,
    sleep: (ms) => {
      clock.now += ms;
      return Promise.resolve();
    },
  });
  const responses: Message[] = [];
  const respond = (m: Message) => {
    responses.push(m);
    slack.sent.push({ kind: "respond", message: m });
    return Promise.resolve();
  };
  try {
    await fn({ serve, slack, store, app, logs, clock, respond, responses });
    // Every test ends with the leak check: no secret in anything said or logged,
    // except the consent URL in the ephemeral reply to the person linking.
    const everything = [...slack.texts(), ...logs];
    for (const secret of ALL_SECRETS) {
      const where = everything.filter((t) => t.includes(secret));
      if (secret === CONSENT_URL) {
        assert(
          where.every((t) => slack.texts("respond").includes(t)),
          "consent URL went somewhere other than the ephemeral reply",
        );
      } else {
        assertEquals(where, [], `a secret leaked`);
      }
    }
  } finally {
    await serve.close();
  }
}

export const ack = () => Promise.resolve();
let triggers = 0;
export const cmd = (command: string, text = "", who = PAT, channelId = "C0001") => ({
  command,
  text,
  teamId: who.teamId,
  userId: who.userId,
  channelId,
  triggerId: `trig-${++triggers}`,
});

export function linkFor(who = PAT, expiresAt = "2026-11-09T21:00:00.000Z"): LinkRecord {
  return {
    ...who,
    delegationId: "dlg-1",
    accessToken: new Secret(ACCESS_TOKEN),
    accessTokenExpiresAt: expiresAt,
    refreshToken: new Secret(REFRESH_TOKEN),
    expiresAt: "2026-12-09T20:00:00.000Z",
    username: "pat",
    linkedAt: "2026-11-09T19:00:00.000Z",
  };
}
