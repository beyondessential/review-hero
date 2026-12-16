# Review Hero 🦸

AI-powered pull request review, running GLM models through [OpenRouter](https://openrouter.ai/) and delivered as a reusable GitHub Actions workflow.

Review Hero runs a set of specialised review agents in parallel (bugs, performance, design, security — plus any repo-specific ones you define), deduplicates their findings, and posts a consolidated review on your PR via a GitHub App.

## How it works

```
PR checkbox checked
        │
        ▼
   ┌─────────┐    GLM selects     ┌──────────────────────────────┐
   │ Triage  │──── agents ───────>│ Review agents (x N x voters) │
   │  (GLM)  │   filters diff     │      (GLM, concurrent)       │
   └─────────┘                    └──────────────┬────────────────┘
                                                 │ JSON findings
                                                 ▼
                                        ┌─────────────────┐
                                        │  Orchestrator   │
                                        │  consensus      │
                                        │  suppress       │
                                        │  dedup + post   │
                                        └─────────────────┘
```

Triage, the agents, consensus and the second look run in one job. The orchestrator posts from a second, short job on `ubuntu-slim`.

1. **Triage** — triggered when a checkbox in the PR body is checked. Asks GLM which agents are relevant, strips ignored files from the diff, and sets the number of voters each agent runs (see [Voter consensus](#voter-consensus)).
2. **Review agents** — concurrent Claude Code CLI processes pointed at OpenRouter, each with a specialised prompt. The CLI installed is the newest release at least a week old, so a broken or compromised release has time to be caught first. They start while the runner stays under 80% memory use (measured from the processes themselves) and the provider is not rate limiting, up to `concurrency` when set. When there is more than one voter, each agent runs that many times independently for consensus. A voter that crashes is retried once, and one that returns no usable findings is replaced once. Agents have read-only access to the repo so they can explore surrounding code for context, and run with no GitHub token in their environment.
3. **Consensus and second look** — applies voter consensus per agent (when enabled). Where findings below the majority cluster in a part of the code, fresh checkers take a second look at them (see [Second look](#second-look)).
4. **Orchestrator** — filters against suppression rules, learned feedback and [earlier rejections](#earlier-rejections), deduplicates findings by file and line proximity, resolves stale review threads, then posts inline review comments (critical/suggestion) and a summary comment (with a nitpicks table). It can also post the round's findings as JSON to a URL you name (see [Posting findings as data](#posting-findings-as-data)).

## Prerequisites (once per owner — user or org)

### 1. Create a GitHub App

Create a [new GitHub App](https://github.com/settings/apps/new) (org-level or personal — either works). The app needs these permissions:

- **Pull requests**: Read & write
- **Contents**: Read & write (for auto-fix commits)
- **Issues**: Read & write
- **Actions**: Read (for fetching CI failure logs)

You can name the app whatever you like — Review Hero detects the app's identity at runtime.

### 2. Generate a private key

In the GitHub App's settings page, scroll to the **Private keys** section at the bottom and click **Generate a private key**. This downloads a `.pem` file — the contents of this file are the private key.

> **Note:** This is _not_ the same as the "Client secret" in the app's OAuth settings. The private key is a PEM file used to mint short-lived installation tokens.

### 3. Install the app on your repos

Go to the app's **Install App** page and install it on your account or organisation. Select the specific repositories you want to enable Review Hero on.

### 4. Set secrets

You need three secrets. These can be set at the **org level** (recommended — all repos inherit them automatically) or **per-repo**:

| Secret                           | Value                                                    |
|----------------------------------|----------------------------------------------------------|
| `REVIEW_HERO_APP_ID`             | The App ID (found on the app's settings page)            |
| `REVIEW_HERO_PRIVATE_KEY`        | The full contents of the `.pem` private key file         |
| `REVIEW_HERO_OPENROUTER_API_KEY` | Your [OpenRouter API key](https://openrouter.ai/keys), for every model call |

> **Tip:** If you set secrets at the org level, you can scope `REVIEW_HERO_PRIVATE_KEY` to only the repos that use Review Hero. `REVIEW_HERO_OPENROUTER_API_KEY` can also be set per-repo if you want separate billing.

## Setup (per repo)

### 1. Add the caller workflow

Create `.github/workflows/ai-review.yml` in your repo:

```yaml
name: Review Hero
on:
  pull_request:
    types: [opened, reopened, edited]

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    uses: beyondessential/review-hero/.github/workflows/review.yml@v1
    secrets: inherit
```

`secrets: inherit` passes through the app credentials and OpenRouter key automatically.

> **Tip:** If you use `trigger: always` and want reviews to re-run on every push, add `synchronize` to the `types` list. This is not included by default to avoid unnecessary workflow invocations — in `checkbox` mode (the default) `synchronize` events are ignored anyway.

### 2. Add the checkbox to your PR template

Add this to your `.github/pull_request_template.md`:

```markdown
- [ ] **Run Review Hero** <!-- #ai-review -->
```

The `<!-- #ai-review -->` comment is required — it's how the workflow identifies the checkbox.

When a PR author (or reviewer) checks this box, Review Hero runs. The box is automatically unchecked after the review completes so it can be re-triggered later.

That's it — no other per-repo configuration needed.

### 3. (Optional) Enable Auto-Fix

Auto-Fix automatically fixes unresolved review comments and/or CI failures by committing directly to the PR branch. It's opt-in per repo — add a second caller workflow to enable it.

Create `.github/workflows/ai-auto-fix.yml`:

```yaml
name: Review Hero Auto-Fix
on:
  pull_request:
    types: [opened, reopened, edited]

permissions:
  actions: read
  contents: write
  pull-requests: write

jobs:
  auto-fix:
    uses: beyondessential/review-hero/.github/workflows/auto-fix.yml@v1
    secrets: inherit
```

> **Note:** Do _not_ add `synchronize` here — auto-fix pushes commits to the PR branch, so triggering on new pushes would cause an infinite loop.

Then add the checkboxes to your PR template:

```markdown
- [ ] **Auto-fix review suggestions** <!-- #auto-fix -->
- [ ] **Auto-fix CI failures** <!-- #auto-fix-ci -->
- [ ] **Save suppressions** <!-- #save-suppressions -->
```

Each checkbox triggers independently — you can fix review comments, fix CI failures, run the suppressions-from-feedback step on its own, or any combination. Like the review checkbox, they're automatically unchecked after completion. The suppressions step also runs automatically at the end of any auto-fix run; the `Save suppressions` checkbox is only needed when you want to trigger it without auto-fix. See [Learning from feedback](#learning-from-feedback).

**Note:** Auto-Fix needs broader permissions than review (`contents: write` to push commits, `actions: read` to fetch CI logs). Your GitHub App also needs write access to push on behalf of the bot.

#### Custom auto-fix rules

If your project has conventions the auto-fix agent should follow (spelling rules, file conventions, etc.), create `.github/review-hero/auto-fix-rules.md`:

```markdown
## Project Rules

- Use Australian/NZ English spelling
- Read `docs/CONVENTIONS.md` for project conventions
```

This file is appended to the auto-fix prompt automatically.

## Configuration (optional)

For repo-specific customisation, create `.github/review-hero/config.yml`:

```yaml
# Project metadata — included in the agent system prompt for context
project: Tamanu
description: a healthcare management system

# Extra file patterns to exclude from the diff (added to built-in defaults).
# Patterns support * (any within segment) and ** (any path depth).
ignore_patterns:
  - "some-generated-dir/**"
  - "*.auto.ts"

# Largest diff to review, in KB, after ignored files are stripped (default 2000).
max_diff_kb: 2000

# Custom agents — one entry per .md file in .github/review-hero/prompts/
agents:
  project-conventions:
    name: "Project Conventions"
    description: "Tamanu conventions, migrations, FHIR, sync, permissions"
```

### Custom agents

Drop a `.md` file into `.github/review-hero/prompts/` and it becomes an agent. The filename (minus `.md`) is the agent key, which must consist of **lowercase alphanumeric characters and hyphens only** (e.g. `project-conventions`, `my-rules`) and must not end in `-voter-` followed by a number, which names a voter's results. Keys that don't match are ignored. Define the agent's display name and triage description in `config.yml` under `agents`.

Example — `.github/review-hero/prompts/project-conventions.md`:

```markdown
# Agent: Project Conventions

Check for project-specific conventions and domain rules.

Read `docs/CONVENTIONS.md` for the rules.

Ignore: high-level architecture, performance, generic security, generic bugs.
```

The triage step will automatically discover it and include it in the agent selection.

> **Security note:** Custom agent prompts, `config.yml`, `auto-fix-rules.md`, `auto-merge-rules.md`, and AI rules files (`.cursorrules`, etc.) are always read from the repository's **default branch** (e.g. `main`), not the PR branch. This prevents a pull request from injecting malicious prompt content by adding or modifying these files. Changes to custom agents or config take effect only after they're merged to the default branch.

### Bootstrap branch (initial setup)

When you first install Review Hero on a repo, the default branch won't have a `.github/review-hero/config.yml` yet — the PR that adds it is what you're trying to review! To work around this, you can set an optional repo-level secret:

| Secret                          | Value                                                        |
|---------------------------------|--------------------------------------------------------------|
| `REVIEW_HERO_BOOTSTRAP_BRANCH` | Branch name to read config from while the default branch has none |

When this secret is set and the default branch has no `config.yml`, Review Hero will read all trusted content (config, custom agent prompts, AI rules, auto-fix rules) from the bootstrap branch instead. Once your setup PR is merged and the default branch has the config, the bootstrap branch is ignored — you can delete the secret at that point.

> **Tip:** Set this to the name of your setup PR's branch (e.g. `add-review-hero`), then delete the secret after merging.

### Built-in ignore patterns

These files are always stripped from the diff before triage and agent input:

- `package-lock.json`
- `yarn.lock`
- `pnpm-lock.yaml`
- `Cargo.lock`
- `go.sum`
- `composer.lock`
- `Gemfile.lock`
- `poetry.lock`
- `bun.lockb`
- `flake.lock`
- `*.generated.*`

Extend this list with `ignore_patterns` in your config.

### Diff size limit

A diff over `max_diff_kb` (2000 by default, measured after ignored files are stripped) is not reviewed. Review Hero comments with the diff's size and its largest files instead, whatever `summary-comment` is set to, and makes no model calls. A diff too big for the model would otherwise fail every agent.

## Noise reduction

Review Hero includes two complementary mechanisms to improve signal-to-noise ratio.

### Voter consensus

When a review runs 2 or more voters, each review agent runs that many independent times and only findings that a majority of voters agree on are kept. This significantly reduces false positives — noise tends to vary between runs while real issues are consistently found.

The number of voters follows the size of the filtered diff:

| Changed diff lines | Voters per agent |
|--------------------|------------------|
| Under 100          | 1 (no consensus) |
| 100 or more        | `voters`         |

Every agent in a review runs the same number of voters, never more than 10.

```yaml
jobs:
  review:
    uses: beyondessential/review-hero/.github/workflows/review.yml@v1
    with:
      voters: 3  # Run each agent 3 times on a typical diff, keep findings with ≥2/3 agreement
    secrets: inherit
```

The consensus threshold is a strict majority of the review's voter count — for 3 voters, a finding needs at least 2 to agree (same file, within 5 lines). A voter that contributed nothing still counts toward that number. Each voter runs the same prompt — natural LLM stochasticity provides diversity, while real issues are found consistently.

**Cost impact:** Voters multiply agent costs linearly. The default of 3 voters strikes a good balance between noise reduction and cost.

### Second look

Findings below the majority are usually noise, but sometimes several voters each flag something different in the same part of the code, or a lone finding looks serious. While grouping findings, the consensus model names up to three such contested areas per agent.

Each contested area gets fresh checkers: runs of the same agent, given the diff and the area's findings, which read the code and confirm or reject each one. Every confirmation counts as a vote, and an area gets as many checkers as a finding from a single voter needs to reach the majority (one for 3 voters, two for 5). A finding whose voters and confirming checkers reach the majority is posted with the rest; the summary's filtering line says how many a second look confirmed.

A review takes at most one second look, and none when it runs a single voter. If the second look fails or runs out of time, the review posts from consensus as it stood.

### Choosing the model

Every model call goes through [OpenRouter](https://openrouter.ai/) with the `REVIEW_HERO_OPENROUTER_API_KEY` secret:

- Review agents and checkers: GLM 5.3 Flash (`z-ai/glm-5.3-flash:nitro`), with a flat 20-turn budget
- Triage and suppression matching: GLM 5.3 Flash
- Consensus and grouping: GLM 5.4 (`z-ai/glm-5.4:nitro`)
- Auto-fix: the `model` input, GLM 5.4 by default

A hidden marker in the PR description can pick another agent model from `ALLOWED_MODELS` in `scripts/lib.mjs`; any other id logs a warning and is ignored.

```markdown
<!-- review-hero: model=z-ai/glm-5.3-flash:nitro -->
```

### Suppression rules

Create `.github/review-hero/suppressions.yml` to define patterns of findings to filter out:

```yaml
- pattern: "missing error handling on optional field"
  context: "when the value has a default or is in test code"
  reason: "our codebase uses defaults extensively, this is expected"

- pattern: "consider using a constant for this value"
  context: "single-use values in test files"
  reason: "magic numbers in tests are fine"
```

Each suppression rule is a natural language description. At review time, GLM checks each finding against suppressions and filters out matches. The OpenRouter key (already required) covers this, and the calls are very cheap.

### Learning from feedback

Review Hero automatically learns from developer feedback:

1. **During review** — If previous Review Hero comments on the same PR have 👎 reactions, those rejected findings are used as ephemeral suppressions for the current review cycle (so the same false positive doesn't reappear when re-reviewing).

2. **During auto-fix** — When auto-fix runs and detects 👎 reactions on Review Hero comments, it reads any developer replies in the thread to understand why, generates suppression rules, and commits them to `.github/review-hero/suppressions.yml` on the PR branch. After the PR merges, those suppressions become permanent.

3. **By ticking `Save suppressions`** — Runs the same step as #2 on demand without invoking auto-fix. Useful when there's nothing to auto-fix but you've added 👎 reactions you want captured, or when you want to re-run the step after replying with more context.

To reject a Review Hero finding: add a 👎 reaction to the comment. Optionally reply in the thread explaining why — this helps generate better suppression rules.


## Posting findings as data

Alongside the comments it posts for people, a review can send each round's findings as JSON to a URL you name, so a service gets every finding whole, with its severity, location and origin as fields, rather than parsing them back out of comment text. It is off by default.

To turn it on, set the `findings-url` input to an `https` URL and grant `id-token: write` to the job that calls the review, so it can request a GitHub Actions identity token:

```yaml
jobs:
  review:
    permissions:
      contents: read
      pull-requests: write
      id-token: write
    uses: beyondessential/review-hero/.github/workflows/review.yml@v1
    with:
      findings-url: https://findings.example.com/api/rounds
    secrets: inherit
```

Grant it on that job rather than the whole workflow, so no other job in your workflow can request a token addressed to your receiver.

Only the posting job requests a token, just before the post, with the URL's origin as its audience. The token is the post's bearer, so the receiver needs no secret shared with you and can check who sent it with GitHub. A review with no `id-token: write` can't request one, and nor can a review on a pull request from a fork, because GitHub gives a fork's workflow none. Either reports `no-token` in the [completion block](#review) and posts nothing.

The post happens after the inline review and before the summary comment (unless you [leave the comments off](#leaving-the-comments-off)), so each finding carries the id of its GitHub review comment, and the completion block's `findingsPost` says how it went. A post that gets no answer or a server error is tried once more, and the token request and the post, with their retries, are bounded to about a minute together. A post that fails never fails the review: it is logged, `findingsPost` says it was not accepted, and the GitHub comments go out as usual. A 307 or 308 redirect within the URL's own origin is followed, and any other redirect is not, so the token only goes to the origin it is addressed to.

### Earlier rejections

A review with a findings URL also reads the pull request's earlier rejections from it: findings the receiver has already decided are wrong, dismissed, or belong to work of their own. Any finding one of them matches is dropped, above or below the consensus threshold, so a round does not raise again what has already been decided. Nothing more needs setting up: the read is a `GET` to the same URL, made by the posting job with an identity token on the same terms as the post, and bounded to about half a minute.

A finding matches a rejection only when it raises the same concern in the same file, judged by the filtering model. A rejection's reason helps that judgement but never matches a finding on its own, and a rejection an agent made never drops a critical. A dropped finding is not posted anywhere or counted in the round's severities; the summary's filtering line says how many were "rejected earlier", and the completion block carries the count as `counts.rejected` and how the read went as `rejectionsRead`. A receiver that does not answer the read costs the review nothing but repeated findings, and the library's `parseRejections(…)` and `filterWithRejections(…)` apply a list of rejections from anywhere. [Receiving findings](docs/receiving-findings.md#earlier-rejections) describes the read for a receiver.

### Leaving the comments off

If the receiver shows the findings to people itself, the comments Review Hero posts to the pull request can be left off. Two inputs set this, `per-issue-comments` for the inline review and `summary-comment` for the summary comment (which carries the [completion block](#completion-comments), and holds the nitpicks), each with the same values:

| Value | The comment is posted |
|-------|-----------------------|
| `always` (default) | Whatever happened to the findings post. |
| `standalone` | Unless the receiver accepted the findings (a 2xx). A post that was refused, got no answer, had no token, had an invalid URL or errored, or no `findings-url` at all, leaves the comment to stand alone, so it is posted. |
| `never` | Not at all. With no `findings-url` what the comment would have said goes nowhere, and the review warns in its log. |

```yaml
    with:
      findings-url: https://findings.example.com/api/rounds
      per-issue-comments: standalone   # inline review only when the findings were not accepted
      summary-comment: always          # summary and completion block every round
```

A value that is not one of the three is warned about in the log and treated as `always`. A review that leaves a comment off says so in its log, and still unticks the Review Hero checkbox.

With `per-issue-comments: standalone` the findings are posted before the inline review, so the receiver's answer can decide whether it goes up, and no finding carries a `commentId`. Any other value posts the findings in the order described above, and only `never` leaves them without comment ids.

Leaving comments off costs:

- [Auto-fix](#3-optional-enable-auto-fix) reads Review Hero's review comments, so it has nothing to work from when the inline review is left off.
- With the summary left off, the pull request has no [completion comment](#completion-comments) for the round, so a tool that tracks Review Hero from those comments sees nothing for it.
- The summary's round number is counted from summary comments, so it skips rounds whose summary was not posted.

The payload's JSON Schema is in [`schemas/findings-round.v1.json`](schemas/findings-round.v1.json), and [Receiving findings](docs/receiving-findings.md) tells a service how to check a post and what to expect from it. The library's `buildRoundFindings(…)` and `buildFindingsPayload(…)` build the same payload from a review pipeline's outputs, and `matchCommentIds(…)` finds each inline finding's GitHub comment id in a posted review's comments.

## Completion comments

When a review or auto-fix run ends, Review Hero posts a completion comment on the PR. Each one names the commit the run worked on, as a short SHA linked to the commit within the PR, and ends with a hidden, machine-readable block so other tools can track Review Hero without parsing the visible text:

```
<!-- review-hero:completion {"schema":1,"kind":"review","outcome":"completed","reviewedSha":"…","counts":{…},"runUrl":"…","reviewHero":{"ref":"v1","sha":"…"}} -->
```

The block is a single-line JSON object inside an HTML comment, so GitHub doesn't render it. Any `>` in a value is written as `\u003e`, so nothing inside the JSON can close the comment early. It carries only run metadata and counts, never finding text. A review is always made against one commit: the PR head as of the event that triggered it. The diff, the agents' checkout, and the inline comments all use that commit, even if the PR moves on while the review is running.

`schema` is the version of the block's shape. Adding a field keeps the same number. Removing a field or changing what one means increments it. The library exports `parseCompletionBlock(body)` to read the block and `buildCompletionBlock(fields)` to write one.

> **Check the author before trusting a block.** Anyone who can comment on a PR can post a well-formed completion block, so the block alone proves nothing — only a comment authored by your Review Hero app (`{app-slug}[bot]`) does. Within such a comment, `parseCompletionBlock` reads the *last* block, because Review Hero appends its own after any quoted PR text. It also exports `buildReviewResult(…)`, which turns the review pipeline's outputs into a review's `kind`, `outcome`, `reviewedSha` and `counts`. A consumer that runs the review itself gets the same figures as data, and the hosted review writes that same object into its block.

### Fields on every block

| Field | Description |
|-------|-------------|
| `schema` | Version of the block's shape (currently `1`) |
| `kind` | `review`, `auto-fix`, or `save-suppressions` |
| `outcome` | How the run ended; see below for the values each `kind` can have |
| `runUrl` | The GitHub Actions run that posted the comment |
| `runId`, `runAttempt` | The GitHub Actions run id and run attempt that posted the comment, as integers |
| `reviewHero.ref` | The Review Hero ref the caller asked for, e.g. `v1` |
| `reviewHero.sha` | The Review Hero commit that ref resolved to |

All SHAs are full 40-character SHAs.

### `review`

Posted at the end of a review round, or when a review could not complete.

| Field | Description |
|-------|-------------|
| `outcome` | `completed` when at least one agent returned results, `failed` when every agent failed or the diff was [too big to review](#diff-size-limit) |
| `reviewedSha` | The commit that was reviewed |
| `model` | The model the review agents ran on |
| `findingsPost` | How [posting the round's findings](#posting-findings-as-data) went: `accepted` (the receiver answered with a 2xx), `refused` (any other answer), `unreachable` (no answer), `no-token` (the run could not get an identity token), `invalid-url` (`findings-url` is not an `https` URL) or `error` (the run failed on its own side before the receiver could answer, such as building the payload). Left out when `findings-url` is empty |
| `rejectionsRead` | How [reading earlier rejections](#earlier-rejections) went: `answered` (the receiver answered with a list of rejections), `refused` (any other status, or a redirect that is not followed), `unreachable` (no answer), `no-token`, `invalid-url`, `malformed` (a 200 that is not a list of rejections) or `error` (the run failed on its own side). Left out when the review read none: no `findings-url`, every agent failed, or no findings to filter |
| `counts` | `agentsCompleted`, `agentsFailed`, `voters`, `critical`, `suggestion`, `nitpick`, `belowThreshold`, `suppressed`, `rejected` (findings an earlier rejection dropped), `secondLook` (findings below the majority a second look confirmed) |

### `auto-fix`

| Field | Description |
|-------|-------------|
| `outcome` | `fixed` (fixes pushed), `no-changes` (finished without file changes), `partial` (some fixes pushed before the run failed), `failed` (failed without pushing), `nothing-to-fix` (no unresolved review comments or CI failures) |
| `baseSha` | The commit the run started from. Absent if the run failed before checking out a commit |
| `pushedSha` | The new head the run pushed, or `null` if it pushed nothing. Includes any suppressions commit made at the end of the run |
| `counts` | For `fixed` and `no-changes`: `reviewCommentsFixed`, `reviewCommentsSkipped`, `ciFailuresFixed`, `ciFailuresSkipped`, and `suppressionsSaved` (absent if saving suppressions failed). For `partial` and `failed`: `outstanding`, the number of review comments in the local fix prompt. Absent if the run failed before it could count its work |

### `save-suppressions`

Posted when an auto-fix run had nothing to fix and `Save suppressions` was ticked.

| Field | Description |
|-------|-------------|
| `outcome` | `saved` (new suppressions committed), `none` (nothing new to save), `failed` |
| `fixRequested` | `true` if auto-fix was also requested and found nothing to fix |
| `baseSha` | The commit the run started from |
| `pushedSha` | The new head carrying the suppressions commit, or `null` if nothing was pushed |
| `counts` | `saved`, the number of suppressions committed. Absent when `outcome` is `failed` |

## Workflow inputs

The caller workflow can pass these optional inputs:

```yaml
jobs:
  review:
    uses: beyondessential/review-hero/.github/workflows/review.yml@v1
    with:
      trigger: checkbox        # 'checkbox' (default) or 'always'
      runner: ubuntu-latest    # Runner for the review job
      voters: 3                # Voters per agent on a typical diff (1 to disable consensus)
      concurrency: 0           # Most agent processes at once (0 = limited by memory and the provider only)
      findings-url: ''         # https URL to post each round's findings to as JSON (empty = off)
      per-issue-comments: always  # always, standalone (unless findings-url accepts) or never
      summary-comment: always     # likewise, for the summary comment
    secrets: inherit
```

| Input     | Default            | Description |
|-----------|--------------------|-------------|
| `trigger` | `checkbox`         | `checkbox` = only runs when the PR body checkbox is checked. `always` = runs on every PR event. |
| `runner`  | `ubuntu-latest`    | GitHub Actions runner for the review job, which runs the agents. Posting always runs on `ubuntu-slim`. |
| `voters`  | `3`                | Independent voters per agent for a diff of 100 or more changed lines; smaller diffs run one. `>=2` enables consensus filtering. Set to `1` to disable. |
| `concurrency` | `0`            | Most review agent processes running at once. `0` leaves the runner's memory (filled to 80%) and the provider's rate limiting as the only limits; on a runner whose memory cannot be read, it runs at most 8. |
| `findings-url` | empty         | An `https` URL to post each round's findings to as JSON. Empty posts nothing. Needs `id-token: write` in the caller; see [Posting findings as data](#posting-findings-as-data). |
| `per-issue-comments` | `always` | Whether to post the inline review: `always`, `standalone` (unless the `findings-url` receiver accepted the findings) or `never`. See [Leaving the comments off](#leaving-the-comments-off). |
| `summary-comment` | `always` | Whether to post the summary comment, with its completion block: `always`, `standalone` or `never`. See [Leaving the comments off](#leaving-the-comments-off). |

> [!NOTE]
> `ubuntu-slim` caps a job at 15 minutes, and setup and every agent run in the review job, so they have to fit within that. A review job on `ubuntu-slim` warns about this in the job log.

### Auto-Fix inputs

```yaml
jobs:
  auto-fix:
    uses: beyondessential/review-hero/.github/workflows/auto-fix.yml@v1
    with:
      model: z-ai/glm-5.4:nitro
      runner: ubuntu-slim       # Runner for trigger check + review fixes
      ci-runner: ubuntu-latest  # Runner when fixing CI failures (may need build tools)
    secrets: inherit
```

| Input       | Default            | Description |
|-------------|--------------------|-------------|
| `model`     | `z-ai/glm-5.4:nitro` | The OpenRouter model used for auto-fix. |
| `runner`    | `ubuntu-slim`      | GitHub Actions runner for the trigger check and review-only fixes. |
| `ci-runner` | `ubuntu-latest`    | GitHub Actions runner used when fixing CI failures (needs build tools, test runners, etc.). Automatically selected when the CI failures checkbox is checked. |

## Base agents

| Agent        | Focus |
|--------------|-------|
| **Bugs & Correctness** | Logic errors, edge cases, null access, race conditions, type mismatches, error handling gaps |
| **Performance** | Expensive loops, unbounded growth, N+1 queries, resource exhaustion, missing pagination |
| **Design & Architecture** | Wrong abstractions, DRY violations, over-engineering, separation of concerns |
| **Security** | Injection, XSS, auth bypass, data exposure, input validation, path traversal |

The triage step uses GLM to skip agents that aren't relevant to the changed files. **Bugs** is always included.

## Cost

### GitHub Actions minutes

Review Hero uses [reusable workflows](https://docs.github.com/en/actions/sharing-automations/reusing-workflows), which means all jobs run against the **calling repo's** Actions minute quota and billing — not this repo's. Each review run (two jobs: one for triage and the agents, and a short one that posts) and each auto-fix run count towards your repo's monthly included minutes or usage charges.

### Review

- **Triage**: one GLM call per run (~100 tokens out). Very cheap.
- **Agents**: one GLM session per selected agent and voter, capped at 20 tool-use turns. This is where most cost comes from.
- **Diff filtering**: lockfiles and generated files are stripped before agents see them, which avoids wasting tokens on noise.

### Auto-Fix

- One GLM session with up to 30 tool-use turns.
- Has `Read`, `Edit`, `Glob`, and `Grep` tools. If fixing CI failures, `Bash` is also enabled so it can run commands to verify fixes.
- Cost depends on how many review comments / CI failures need fixing, but is typically comparable to a single review agent run.

## Versioning

Review Hero follows [semantic versioning](https://semver.org/). Consumer workflows should pin to a **major version tag** (e.g. `@v1`), which automatically receives backwards-compatible updates:

```yaml
uses: beyondessential/review-hero/.github/workflows/review.yml@v1
```

- **Patch releases** (e.g. `v1.0.1`) — bug fixes, prompt tweaks, minor improvements.
- **Minor releases** (e.g. `v1.1.0`) — new features, new agents, new inputs with backwards-compatible defaults.
- **Major releases** (e.g. `v2.0.0`) — breaking changes to workflow inputs, secrets, or behaviour that requires consumer updates.

If you need to pin to an exact version for stability, use the full semver tag:

```yaml
uses: beyondessential/review-hero/.github/workflows/review.yml@v1.2.3
```

## PR template snippet

Here's a complete block you can drop into `.github/pull_request_template.md`:

```markdown
### 🦸 Review Hero

- [ ] **Run Review Hero** <!-- #ai-review -->
- [ ] **Auto-fix review suggestions** <!-- #auto-fix -->
- [ ] **Auto-fix CI failures** <!-- #auto-fix-ci -->
- [ ] **Save suppressions** <!-- #save-suppressions -->
```

Omit the auto-fix lines if your repo doesn't use that workflow.
