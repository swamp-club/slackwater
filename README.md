# Slackwater

Slackwater is swamp's reference Slack app. A person links their Slack account to their swamp account
once. After that, Slack commands run swamp workflows **as that person**, and the Approve and Reject
buttons decide approval gates **as whoever clicks**. Serve checks each request against that person's
grants and records them as the actor, so permissions and the audit trail stay in swamp.

It talks to serve only over serve's HTTP routes for integrations. The whole protocol is in one
module, [`src/serve/client.ts`](src/serve/client.ts), written to be read: copy it, or read it to
build the same thing in another language.

## What people see

- `/slackwater link` replies, visible only to the person, with a button to sign in to swamp-club and
  agree to what the app may do for them. When they agree, the app messages them who they're linked
  as.
- A command from the commands file, such as `/scale-web`, opens a form. Submitting it starts the
  workflow as that person and posts a message that follows the run step by step.
- When the run reaches an approval gate, the message shows the gate's question with **Approve** and
  **Reject**. A click decides as the person who clicked. If serve refuses them, they're told why,
  only they can see it, and nothing is recorded.
- When a software factory asks for an approval, its button opens a private form to answer it. See
  [Answer a software factory's approvals](#answer-a-software-factorys-approvals).
- `/slackwater run <workflow> name=value …` runs any workflow without a form. `/slackwater status`
  shows who you're linked as, and `/slackwater unlink` ends the link.

`/slackwater` is the app's own command. To call it something else, set `appCommand` in the commands
file, or change `DEFAULT_APP_COMMAND` in [`src/commands.ts`](src/commands.ts), then rebuild the
manifest.

## How it works

```
Slack ──Socket Mode──▶ Slackwater ──HTTPS──▶ swamp serve ──▶ swamp-club (sign-in, consent)
                          │
                          └─ store: each person's tokens, encrypted
```

1. **Linking.** The app calls `POST /api/v1/delegations/links` with its integration credential, the
   person's Slack identity and the ceiling, which is the most the link may ever do. Serve gives back
   a consent URL, which the app shows only to that person. The app polls `/redeem` until they agree,
   and then serve hands over an access token (good for one hour) and a refresh token (good for the
   life of the link, 30 days).
2. **Acting.** Each run, status check and decision is a `POST /api/v1/action` carrying that person's
   access token. Reading a factory's approval ledger is a `POST /api/v1/request` with the same
   token. Serve applies their own grants, cut down to the ceiling. The app never decides who may do
   what.
3. **Staying linked.** The app refreshes the access token before it expires. If serve refuses a
   refresh with `not_admitted`, `suspended` or `links_unavailable`, the link is paused: the app
   keeps the tokens and tells the person why. Any other refusal means the link is over, and the
   person is asked to link again.

Details worth knowing before you change anything:

- Every serve call has a timeout. Starting a run carries an idempotency key made from Slack's
  trigger or form id, so a retry returns the same run instead of starting another.
- A decision sends back the gate's `suspendedAt`, which comes from `workflow.approvals`. So a click
  on an old message can't decide a gate that has since reopened (`gate_reopened`), and a second
  click gets `already_decided`.
- Slack must hear back within 3 seconds. Every handler acknowledges first and does the slow part
  afterwards.
- If the swamp-club account that agreed has a different email from the person's Slack profile, the
  link stands (swamp-club only allows that after the person confirms the account is theirs), and the
  app tells them which account they're linked as.
- If serve answers `consent_required`, the person's grants allow the action but they didn't agree to
  it when linking. The app asks them to link again.
- Only people in the workspace the app is installed in are served. People from other workspaces, for
  example in Slack Connect channels, are refused.

## Setting it up

You need [Deno](https://deno.com) 2.x, a swamp serve that people sign in to through swamp-club
(OAuth mode), and a Slack workspace where you can create apps.

### 1. Serve

Serve must run in OAuth mode and admit the people who will link:

```sh
swamp serve --auth-mode oauth --allowed-collectives <your-collective> --admins <you> ...
```

Serve must be registered to your collective: start it the first time with a collective API token
(`swamp auth token create --collective <your-collective> --scopes oauth:manage,serve:*`, passed as
`SWAMP_API_KEY`), so its swamp-club client belongs to the collective. swamp-club offers links only
to a collective's serve.

Your collective must be on an active trial or a paid plan, which every collective needs for links.
Then register the app as an integration on the serve's repository:

```sh
swamp access integration register slackwater --name "Slackwater" \
  --ceiling 'run,read,approve=workflow:scale-web' \
  --require-email-match
```

- `--ceiling` is the most any link may ask for. List each workflow the commands file uses. `read`
  lets the app follow runs and find their gates.
- `--require-email-match` makes swamp-club refuse a link unless the person's Slack email matches
  their swamp-club email. Leave it on unless you have a reason not to.
- The command prints the integration credential (`swi1.…`) **once**. Put it straight into `.env`
  (step 3).

People still need their own grants on serve: run, read and approve on the workflows they'll use. The
ceiling only limits what the app may do; it never adds to what a person may do. This includes
serve's admins: an admin's blanket authority doesn't carry through an integration, so admins need
the same grants as everyone else.

```sh
swamp access grant create --subject user:<their id> --allow run,read,approve --on workflow:scale-web
```

Turn on serve's audit trail, so there's a record of who did what through the app. Without an `audit`
section in serve's config, serve keeps no audit events. The minimum is:

```yaml
audit:
  stores:
    - target: default
```

`swamp audit log` then shows each request with the person, the workflow and `integration:slackwater`
as the client.

### 2. The Slack app

1. Copy `demo/commands.yaml` to `commands.yaml` and edit it for your workflows (see
   [Commands](#commands)). Then build the manifest:
   ```sh
   deno task manifest commands.yaml > manifest.json
   ```
   For the demo as it stands, `demo/manifest.json` is already built.
2. Go to <https://api.slack.com/apps>, choose **Create New App → From a manifest**, pick the
   workspace and paste `manifest.json`.
3. Under **Basic Information → App-Level Tokens**, choose **Generate Token and Scopes**, name it
   (for example `socket`), add the scope `connections:write` and generate. This is the `xapp-…`
   token.
4. Under **Install App**, install it to the workspace. This gives the **Bot User OAuth Token**,
   `xoxb-…`.
5. Invite the app to any channel where runs should be posted: `/invite @slackwater`.

When the commands file changes, rebuild the manifest and paste it into the app's **App Manifest**
page. Slack only delivers commands that the manifest lists.

The app asks Slack for `commands`, `chat:write`, `users:read` and `users:read.email` (the email is
what serve matches against swamp-club). It uses Socket Mode, so it needs no public URL and no
signing secret.

### 3. Configuration

```sh
cp .env.example .env
chmod 600 .env
```

Fill it in. Every setting is described in [`.env.example`](.env.example). Generate the store key
with `openssl rand -base64 32` and keep it: without it the store can't be read and everyone has to
link again.

`.env` is ignored by git. Never commit it, and never paste its values into Slack, an issue or a
chat.

### 4. Run it

```sh
deno task start
```

It logs one JSON line per event: event names, ids and serve's error codes, never tokens or URLs.
Check it works with `/slackwater link` in Slack.

## Commands

`commands.yaml` lists the slash commands, the workflow each one runs and the form that collects its
inputs:

```yaml
appCommand: /slackwater # the app's own command; this is the default
appName: Swamp # the app's name in Slack, which can't contain "Slack"
botName: slackwater # how people @mention the app
ceiling: # what a person agrees the app may do for them; must fit the integration's ceiling
  - actions: [run, read, approve]
    resource: "workflow:scale-web"
commands:
  - command: /scale-web
    workflow: scale-web
    title: Scale the web tier # the form's title, at most 24 characters
    description: Change how many web servers are running
    report: channel # or dm: the run goes only to the person's DMs with the app
    fields:
      - name: count # the workflow input this fills
        label: How many web servers
        type: number # text, number or select
        min: 0
        max: 4
      - name: reason
        label: Why
        type: text
        required: false
```

The fields are declared here because serve's HTTP routes don't describe a workflow's inputs. Keep
them in step with the workflow. If they disagree, serve refuses the run and the person is told.

## The demo

`demo/` holds a worked example: the `/scale-web` command and a swamp repository,
[`demo/swamp`](demo/swamp), with the `scale-web` workflow it runs. The workflow plans a change in
the number of web servers, waits at an approval gate, then applies it. For now it **fakes AWS** and
keeps the server count in a local file, so the Slack side can be tried with no cloud account.

To try it, serve `demo/swamp` with the setup above, using its `serve.yaml`, which turns on the audit
trail (`swamp serve --config serve.yaml --dashboard --auth-mode oauth ...`; `--dashboard` adds a web
view of runs at `/dashboard`). Then give yourself the grant shown in [Serve](#1-serve).

The workflow sets `autoResume: true`, so serve carries on by itself once the gate is approved.

## Answer a software factory's approvals

A [software factory](https://github.com/swamp-club/swamp-extensions/blob/main/factory/README.md) can
wait for people to approve a plan. It asks in Slack by itself, and Slackwater takes the answers:

1. The factory posts the question, with a button.
2. A click opens a form that only that person sees. It shows the item, the exact version and the
   approval, as the factory's approval ledger has them.
3. They approve or reject, and can give a reason. Slackwater runs the workflow that answers **as
   that person**, and says "Recorded" only when that run succeeded. Otherwise it shows them swamp's
   reason.

Slackwater posts nothing about it in the channel. The factory keeps its own message there up to
date. A click never answers by itself, and a factory's button never decides a workflow's gate.

The button only says where to look, because anybody who can post in the channel can post one like
it. If the ledger is asking about another version, the form says so and stops. It doesn't offer the
newer one, which that person hasn't seen.

### Set it up

Use a separate Slackwater for this, with its own Slack app, `.env` and integration. Then the most
that its links can do is answer approvals.

Serve must run swamp `20261231.121002.0` or later. An older one doesn't tell the approval ledger
that a linked app answered, so the ledger refuses.

1. **The factory's side.** Follow two READMEs of the factory kit, which have the settings and the
   workflows to copy:
   [Slack, to ask for an approval](https://github.com/swamp-club/swamp-extensions/blob/main/factory/slots/output-http/README.md#slack-to-ask-for-an-approval)
   posts the question, and
   [Through an app people linked](https://github.com/swamp-club/swamp-extensions/blob/main/factory/ledgers/approval/README.md#through-an-app-people-linked)
   lets approvals come through an app. In its `apps`, use the id you register below.
2. **The integration.** Its ceiling is the workflow that answers, and reading the factory's data:
   ```sh
   swamp access integration register slackwater-factory --name "Swamp Factory" \
     --ceiling run,read=workflow:acme-answer --ceiling 'read=data:acme-*' \
     --require-email-match
   ```
3. **Each person's grants.** The second one lets them read the approval ledgers, and none of the
   factory's other data:
   ```sh
   swamp access grant create --subject user:<their id> --allow run,read --on workflow:acme-answer
   swamp access grant create --subject user:<their id> --allow read \
     --on 'data:acme-*' --when 'name.endsWith("-approval")'
   ```
4. **Slackwater.** Copy `demo/factory/commands.yaml` to `commands.yaml`, put your factory's names
   in, and build the manifest as in [The Slack app](#2-the-slack-app).
5. **The same bot posts and answers.** Slack sends a click to the app that posted the message. So
   the factory must post with this app's bot token, `xoxb-…`. Keep it in the vault that the kit's
   settings read it from, and invite the bot to the channel.

With a `factory` section in the commands file, the app's own command only links, unlinks and shows
the status: `run` is off.

People link with `/factory link`, once. Whoever controls this app can answer for everybody who
linked it, so let the approval ask for more people than the app may count for: with `need: 2` and
`apps: { slackwater-factory: 1 }`, one of them has to sign in to swamp directly.

## Working on Slackwater

- `deno task ci` runs formatting, lint, type checks and tests, as CI does. The tests use a mock
  serve and a fake Slack. They cover each serve outcome, and every handler test ends by checking
  that no token or credential reached Slack or the log.
- `test/live_serve_test.ts` runs the action route against a real serve. It is skipped unless
  `SLACKWATER_LIVE_SERVE_URL` and `SLACKWATER_LIVE_TOKEN_FILE` are set; see the file.
- Scan for secrets before every push. `deno task hooks` installs a pre-push hook that runs
  `deno task secrets`, which needs [gitleaks](https://github.com/gitleaks/gitleaks). CI runs the
  same scan.
- The store is one encrypted file, which suits a single copy of the app. To run several copies,
  implement the `Store` interface in [`src/store.ts`](src/store.ts) on something shared.

## Layout

| Path                  | What it is                                                     |
| --------------------- | -------------------------------------------------------------- |
| `src/serve/client.ts` | Every serve call, with its request and reply types             |
| `src/serve/secret.ts` | `Secret`, which keeps tokens out of logs, messages and errors  |
| `src/app.ts`          | What the app does for each command, form and click             |
| `src/messages.ts`     | Everything the app says in Slack, and the forms                |
| `src/factory.ts`      | Checking a factory's question against its approval ledger      |
| `src/tokens.ts`       | Refreshing access tokens                                       |
| `src/store.ts`        | The `Store` interface and the encrypted file store             |
| `src/commands.ts`     | Reading `commands.yaml`                                        |
| `src/main.ts`         | Connecting to Slack with Bolt                                  |
| `scripts/manifest.ts` | Building the Slack manifest from `commands.yaml`               |
| `demo/`               | The scale-the-web-tier commands, manifest and swamp repository |
| `demo/factory/`       | The commands file and manifest for a software factory          |

See [SECURITY.md](SECURITY.md) to report a security problem.

## Licence

Slackwater is licensed under the [Apache License, Version 2.0](LICENSE).
