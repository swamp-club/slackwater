import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { parseCommands } from "../src/commands.ts";
import { checkQuestion, parseQuestion } from "../src/factory.ts";
import { ack, cmd, type FakeSlack, harness, linkFor, PAT } from "./harness.ts";
import {
  ACCESS_TOKEN,
  ACCESS_TOKEN_2,
  actionOk,
  dataFrame,
  failure,
  frames,
  type MockServe,
  type RecordedCall,
} from "./mock_serve.ts";

const FACTORY = parseCommands(`
ceiling:
  - actions: [run, read]
    resource: "workflow:acme-answer"
  - actions: [read]
    resource: "data:acme-*"
factory:
  answer: acme-answer
  items: acme-
`);
const READ = "/api/v1/request";
const RUN = "action:workflow.run";
const LOOK = "action:workflow.history.get";
const SUBJECT = "plan:acme-1@v1#1";
const VALUE = `owner ${SUBJECT}`;

const asked = (subject: string) => ({ subject, itemId: "id-1", answers: [] });
const requests = (...subjects: string[]) => ({ kinds: { plan: subjects.map(asked) } });
const settings = { settings: { approvals: { plan: { owner: { from: ["ann"], need: 1 } } } } };

const frame = (call: RecordedCall, content: unknown) =>
  frames(call, dataFrame(JSON.stringify(content)));
const refusedFrame = (code: string) => (call: RecordedCall) =>
  frames(call, { type: "error", error: { code, message: `mock ${code}` } });
const nameOf = (call: RecordedCall) => (call.body.payload as { dataName: string }).dataName;

/** Serve with these two records, a run that starts, and one that ended so. */
function ledger(serve: MockServe, kept: unknown = requests(SUBJECT), run?: unknown) {
  serve.on(READ, (call) => frame(call, nameOf(call) === "requests-main" ? kept : settings));
  serve.on(
    RUN,
    actionOk("workflow.run", { runId: "run-9", workflowName: "acme-answer", replayed: false }),
  );
  serve.on(LOOK, actionOk("workflow.history.get", run ?? runView("succeeded")));
}
const runView = (status: string, error?: string) => ({
  id: "run-9",
  workflowId: "wf-9",
  workflowName: "acme-answer",
  status,
  jobs: [{ name: "answer", status, steps: [{ name: "answer", status, ...(error && { error }) }] }],
});

let clicks = 0;
const click = (value = VALUE, more = {}) => ({
  actionId: "factory_answer",
  value,
  ...PAT,
  channelId: "C0001",
  actionTs: `factory-${++clicks}`,
  triggerId: "trig-1",
  ...more,
});
const answers = (answer?: string, reason?: string, more = {}) => ({
  viewId: "V1",
  ...PAT,
  privateMetadata: VALUE,
  values: {
    answer: { value: { selected_option: answer ? { value: answer } : null } },
    reason: { value: { value: reason ?? null } },
  },
  ...more,
});
const last = (slack: FakeSlack) => JSON.stringify(slack.sent.at(-1)!.message);
const inChannel = (slack: FakeSlack) => slack.of("post").filter((s) => s.channel?.startsWith("C"));
const runs = (serve: MockServe) => serve.calls.filter((c) => c.body.type === "workflow.run");

Deno.test("a button's value is an approval and one exact version", () => {
  assertEquals(parseQuestion("owner plan:acme-1@sha256:ab#2"), {
    approval: "owner",
    subject: "plan:acme-1@sha256:ab#2",
    kind: "plan",
    item: "acme-1",
  });
  for (
    const broken of [
      "",
      "owner",
      SUBJECT,
      `Owner ${SUBJECT}`,
      `owner  ${SUBJECT}`,
      `${VALUE} more`,
      `${VALUE}\n`,
      "owner plan:acme-1@v1",
      "owner plan:acme-1@v1#0",
      "owner plan:@v1#1",
      "owner plan:acme-1@#1",
      "owner plan:acme-1@v@2#1",
    ]
  ) assertEquals(parseQuestion(broken), undefined, broken);
});

Deno.test("only the last version of a kind, and an approval in the settings, can be answered", () => {
  const q = parseQuestion(VALUE)!;
  const stop = (kept: unknown, how: unknown = settings) => {
    const checked = checkQuestion(q, kept, how);
    return checked.ok ? "ok" : checked.stop;
  };
  assertEquals(stop(requests("plan:acme-1@v0#1", SUBJECT)), "ok");
  assertEquals(stop(requests(SUBJECT, "plan:acme-1@v2#1")), "other_version");
  assertEquals(stop(requests("plan:acme-1@v1#2")), "other_version");
  assertEquals(stop(requests()), "not_asked");
  assertEquals(stop({ kinds: {} }), "not_asked");
  assertEquals(stop({ kinds: { plan: {} } }), "unreadable");
  assertEquals(stop({ kinds: { plan: ["x"] } }), "unreadable");
  for (const odd of [null, "x", [], {}]) assertEquals(stop(odd), "unreadable");
  assertEquals(stop(requests(SUBJECT), {}), "unreadable");
  const other = { settings: { approvals: { plan: { security: {} } } } };
  assertEquals(stop(requests(SUBJECT), other), "no_such_approval");
  // Names that every object answers to are not approvals.
  const odd = parseQuestion("constructor constructor:acme-1@v1#1")!;
  assertEquals(checkQuestion(odd, { kinds: {} }, settings), { ok: false, stop: "not_asked" });
  const plain = parseQuestion(`constructor ${SUBJECT}`)!;
  assertEquals(checkQuestion(plain, requests(SUBJECT), settings), {
    ok: false,
    stop: "no_such_approval",
  });
});

Deno.test("factory: a click opens a form at once, then shows what serve has, and answers nothing", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    ledger(serve);
    await store.putLink(linkFor());
    await app.onButton(click(), ack);
    assertStringIncludes(JSON.stringify(slack.sent[0].message), "Checking with swamp");
    assertEquals(slack.sent.map((s) => s.kind), ["view", "view_update"]);
    const reads = serve.callsTo(READ);
    assertEquals(reads.map((c) => (c.body.payload as Record<string, unknown>).modelIdOrName), [
      "acme-1-approval",
      "acme-1-approval",
    ]);
    assertEquals(reads.map(nameOf).sort(), ["requests-main", "settings-main"]);
    assertEquals(reads[0].authorization, `Bearer ${ACCESS_TOKEN}`);
    const form = slack.sent[1].message as Record<string, unknown>;
    assertEquals(form.private_metadata, VALUE);
    for (const shown of ["Item: acme-1", `Version: ${SUBJECT}`, "Approval: owner"]) {
      assertStringIncludes(JSON.stringify(form), JSON.stringify(shown));
    }
    assert(!JSON.stringify(form).includes("initial_option"), "an answer was chosen already");
    assertEquals(runs(serve), []);
  }, FACTORY);
});

Deno.test("factory: everything from outside is plain text, and no picture is made of it", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    const odd = "plan:acme-<!channel>*b*@:tada:#1";
    ledger(serve, requests(odd));
    await store.putLink(linkFor());
    await app.onButton(click(`owner ${odd}`), ack);
    const { blocks } = slack.sent[1].message as { blocks: Record<string, unknown>[] };
    const text = blocks.filter((b) => JSON.stringify(b).includes("<!channel>"))
      .map((b) => b.text as { type: string; emoji: boolean });
    assertEquals(text.map((t) => [t.type, t.emoji]), [["plain_text", false], [
      "plain_text",
      false,
    ]]);
  }, FACTORY);
});

Deno.test("factory: an older version stops, and the newer one isn't offered", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    ledger(serve, requests(SUBJECT, "plan:acme-1@v2#1"));
    await store.putLink(linkFor());
    await app.onButton(click(), ack);
    assertStringIncludes(last(slack), "isn't asking about any more");
    assertStringIncludes(last(slack), "run the workflow acme-answer");
    assert(!slack.texts().join().includes("v2"), "the newer version was named");
    assert(!last(slack).includes("private_metadata"), "it can still be sent");
  }, FACTORY);
});

Deno.test("factory: nothing is read for a broken button, another factory's item, or without the setting", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    await store.putLink(linkFor());
    for (const value of ["nonsense", "owner plan:other-1@v1#1"]) {
      await app.onButton(click(value), ack);
      assertStringIncludes(last(slack), "isn't set up to answer that");
    }
    assertEquals([serve.calls, slack.of("view")], [[], []]);
  }, FACTORY);
  await harness(async ({ serve, slack, store, app }) => {
    await store.putLink(linkFor());
    await app.onButton(click(), ack);
    await app.onAnswer(answers("approved"), ack);
    assertEquals([serve.calls, slack.of("view")], [[], []]);
    assertEquals(slack.sent.map((s) => s.kind), ["ephemeral"]);
  });
});

Deno.test("factory: somebody who isn't linked, or is from another workspace, gets no form", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    await app.onButton(click(), ack);
    assertStringIncludes(last(slack), "haven't linked");
    await store.putLink(linkFor());
    await app.onButton(click(VALUE, { teamId: "T9" }), ack);
    assertStringIncludes(last(slack), "own Slack workspace");
    await app.onAnswer(answers("approved", "", { teamId: "T9" }), ack);
    assertEquals(slack.sent.map((s) => s.kind), ["ephemeral", "ephemeral"]);
    assertEquals(serve.calls, []);
  }, FACTORY);
});

Deno.test("factory: a read that serve refuses is said, and the token isn't refreshed for it", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    serve.on(READ, refusedFrame("unauthorized"));
    await store.putLink(linkFor());
    await app.onButton(click(), ack);
    assertStringIncludes(last(slack), "don't have permission");
    assertStringIncludes(last(slack), "run the workflow acme-answer");
    assertEquals(serve.callsTo("/api/v1/delegations/refresh"), []);
    assertEquals(serve.callsTo(READ).length, 2);
  }, FACTORY);
});

Deno.test("factory: an item without a ledger is said in words, not as serve's code", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    serve.on(READ, refusedFrame("data_get_failed"));
    await store.putLink(linkFor());
    await app.onButton(click(), ack);
    assertStringIncludes(last(slack), "couldn't read its records");
    assert(!last(slack).includes("data_get_failed"));
  }, FACTORY);
});

Deno.test("factory: a dead token is refreshed once, and the form still comes", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    serve.on(READ, (call) => {
      if (call.authorization !== `Bearer ${ACCESS_TOKEN_2}`) return failure(401, "unauthorized");
      return frame(call, nameOf(call) === "requests-main" ? requests(SUBJECT) : settings);
    });
    serve.on("/api/v1/delegations/refresh", {
      status: 200,
      body: { accessToken: ACCESS_TOKEN_2, accessTokenExpiresAt: "2026-11-09T22:00:00.000Z" },
    });
    await store.putLink(linkFor());
    await app.onButton(click(), ack);
    assertStringIncludes(last(slack), "private_metadata");
    assertEquals(serve.callsTo("/api/v1/delegations/refresh").length, 1);
  }, FACTORY);
});

Deno.test("factory: the answer runs as the person with the version they saw, and is said when it succeeded", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    ledger(serve);
    const seen = [runView("running"), runView("succeeded")];
    serve.on(LOOK, () => actionOk("workflow.history.get", seen.shift()));
    await store.putLink(linkFor());
    const acks: unknown[] = [];
    await app.onAnswer(answers("approved", "looks right"), (r) => {
      acks.push(r);
      return Promise.resolve();
    });
    assertStringIncludes(JSON.stringify(acks), "Sending your answer");
    const [run] = runs(serve);
    assertEquals(run.authorization, `Bearer ${ACCESS_TOKEN}`);
    assertEquals(run.body.payload, {
      workflowIdOrName: "acme-answer",
      idempotencyKey: "slack.T0001.V1",
      inputs: {
        item: "acme-1",
        subject: SUBJECT,
        approval: "owner",
        answer: "approved",
        reason: "looks right",
      },
    });
    assertEquals(slack.sent.map((s) => s.kind), ["view_update"]);
    assertStringIncludes(last(slack), `Recorded: you approved ${SUBJECT} (owner).`);
  }, FACTORY);
});

Deno.test("factory: a run that failed shows its reason, and never says recorded", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    ledger(serve, undefined, runView("failed", "No more than 1 can approve <!channel>"));
    await store.putLink(linkFor());
    await app.onAnswer(answers("rejected"), ack);
    assertStringIncludes(last(slack), "Its reason: No more than 1 can approve");
    assert(!last(slack).includes("Recorded"));
    const text = (slack.sent.at(-1)!.message as { blocks: { text: { type: string } }[] }).blocks;
    assert(text.every((b) => b.text.type === "plain_text"));
  }, FACTORY);
});

Deno.test("factory: a run that serve won't start, and one that doesn't end, are never recorded", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    ledger(serve);
    serve.on(RUN, failure(403, "forbidden"));
    await store.putLink(linkFor());
    await app.onAnswer(answers("approved"), ack);
    assertStringIncludes(last(slack), "don't have permission");
    assertEquals(serve.calls.filter((c) => c.body.type === "workflow.history.get"), []);
  }, FACTORY);
  for (const look of [actionOk("x", runView("running")), failure(503, "busy")]) {
    await harness(async ({ serve, slack, store, app }) => {
      ledger(serve);
      serve.on(LOOK, look);
      await store.putLink(linkFor());
      await app.onAnswer(answers("approved"), ack);
      assertStringIncludes(last(slack), "hasn't said yet");
      assertStringIncludes(last(slack), "run-9");
      assert(!last(slack).includes("Recorded"));
      assertEquals(slack.sent.length, 1);
    }, FACTORY);
  }
});

Deno.test("factory: a form that was closed gets its result as a direct message, never in the channel", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    ledger(serve);
    slack.closed = true;
    await store.putLink(linkFor());
    await app.onAnswer(answers("approved"), ack);
    assertEquals(slack.sent.map((s) => [s.kind, s.channel]), [["post", PAT.userId]]);
    assertStringIncludes(last(slack), "Recorded: you approved");
    assertEquals(inChannel(slack), []);
  }, FACTORY);
});

Deno.test("factory: nothing is sent without a choice", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    ledger(serve);
    await store.putLink(linkFor());
    for (const odd of [undefined, "maybe"]) {
      const acks: unknown[] = [];
      await app.onAnswer(answers(odd), (r) => {
        acks.push(r);
        return Promise.resolve();
      });
      assertEquals(acks, [{ response_action: "errors", errors: { answer: "Choose one" } }]);
    }
    assertEquals([serve.calls, slack.sent], [[], []]);
    // The same form can be sent once something is chosen.
    await app.onAnswer(answers("approved"), ack);
    assertEquals(runs(serve).length, 1);
  }, FACTORY);
});

Deno.test("factory: a click or a form that Slack sends again does nothing twice", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    ledger(serve);
    await store.putLink(linkFor());
    const one = click();
    await Promise.all([app.onButton(one, ack), app.onButton(one, ack)]);
    assertEquals(slack.of("view").length, 1);
    await Promise.all([
      app.onAnswer(answers("approved"), ack),
      app.onAnswer(answers("approved"), ack),
    ]);
    assertEquals(runs(serve).length, 1);
    assertEquals(inChannel(slack), []);
  }, FACTORY);
});

Deno.test("factory: a form that Slack sends late again shows the result, not that it's sending", async () => {
  await harness(async ({ serve, store, app }) => {
    ledger(serve);
    await store.putLink(linkFor());
    await app.onAnswer(answers("approved"), ack);
    const acks: unknown[] = [];
    await app.onAnswer(answers("approved"), (r) => {
      acks.push(r);
      return Promise.resolve();
    });
    assertEquals(acks.length, 1);
    assertStringIncludes(JSON.stringify(acks), "Recorded: you approved");
    assert(!JSON.stringify(acks).includes("Sending"));
    assertEquals(runs(serve).length, 1);
  }, FACTORY);
});

Deno.test("factory: the form is open before serve is asked", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    ledger(serve);
    const opened: number[] = [];
    serve.on(READ, (call) => {
      opened.push(slack.of("view").length);
      return frame(call, nameOf(call) === "requests-main" ? requests(SUBJECT) : settings);
    });
    await store.putLink(linkFor());
    await app.onButton(click(), ack);
    assertEquals(opened, [1, 1]);
  }, FACTORY);
});

Deno.test("factory: an approval that the ledger doesn't know stops", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    ledger(serve);
    await store.putLink(linkFor());
    await app.onButton(click(`security ${SUBJECT}`), ack);
    assertStringIncludes(last(slack), "doesn't know the approval");
    assert(!last(slack).includes("private_metadata"), "it can still be sent");
  }, FACTORY);
});

Deno.test("factory: a version that moves on while the form is open is answered as shown, and refused", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    ledger(serve);
    await store.putLink(linkFor());
    await app.onButton(click(), ack);
    const { private_metadata } = slack.sent.at(-1)!.message as { private_metadata: string };
    ledger(
      serve,
      requests(SUBJECT, "plan:acme-1@v2#1"),
      runView("failed", `"${SUBJECT}" is not the newest`),
    );
    await app.onAnswer(answers("approved", "", { privateMetadata: private_metadata }), ack);
    const { inputs } = runs(serve)[0].body.payload as { inputs: { subject: string } };
    assertEquals(inputs.subject, SUBJECT);
    assertStringIncludes(last(slack), "is not the newest");
    assert(!last(slack).includes("Recorded"));
  }, FACTORY);
});

Deno.test("factory: the app's own command runs no workflow, and doesn't offer to", async () => {
  await harness(async ({ serve, store, app, respond, responses }) => {
    ledger(serve);
    await store.putLink(linkFor());
    await app.onCommand(cmd("/slackwater", "run acme-answer item=acme-1"), ack, respond);
    await app.onCommand(cmd("/slackwater", "help"), ack, respond);
    assertEquals(serve.calls, []);
    assertEquals(responses[0], responses[1]);
    assertStringIncludes(responses[0].text, "/slackwater link");
    assert(!responses[0].text.includes("/slackwater run"));
  }, FACTORY);
});

Deno.test("factory: its button decides no gate, and a gate's button reads and runs nothing", async () => {
  await harness(async ({ serve, slack, store, app }) => {
    ledger(serve);
    serve.on("action:workflow.approve", failure(409, "already_decided"));
    await store.putLink(linkFor());
    await app.onButton(click(), ack);
    await app.onAnswer(answers("approved"), ack);
    const types = () => serve.calls.map((c) => c.body.type);
    assert(!types().some((t) => /approve|reject/.test(String(t))));
    const before = serve.calls.length;
    const gate = JSON.stringify({ w: "wf-1", r: "run-1", s: "approve", t: "2026-11-09" });
    await app.onButton(click(gate, { actionId: "gate_approve" }), ack);
    assertEquals(types().slice(before), ["workflow.approve"]);
    assertEquals(slack.of("view").length, 1);
  }, FACTORY);
});

Deno.test("factory: the reason that somebody gave is not logged", async () => {
  await harness(async ({ serve, store, app, logs }) => {
    ledger(serve);
    await store.putLink(linkFor());
    await app.onAnswer(answers("rejected", "because of a private thing"), ack);
    assert(!logs.join().includes("private thing"), "the reason was logged");
  }, FACTORY);
});

Deno.test("the factory section names a workflow and its items, and data can only be read", () => {
  const base = `ceiling:\n  - actions: [run]\n    resource: "workflow:x"\n`;
  assertEquals(FACTORY.factory, { answer: "acme-answer", items: "acme-" });
  assertEquals(parseCommands(base).factory, undefined);
  for (
    const [row, problem] of [["{}", "must name the workflow"], ["{answer: x}", "acme-"], [
      "yes",
      "acme-",
    ]]
  ) {
    assertThrows(() => parseCommands(`${base}factory: ${row}\n`), Error, problem);
  }
  const data = `ceiling:\n  - actions: [read, run]\n    resource: "data:acme-*"\n`;
  assertThrows(() => parseCommands(data), Error, "only reads data");
});
