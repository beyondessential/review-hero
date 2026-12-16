# Receiving findings

A Review Hero review can post each round's findings as JSON to a URL its caller names (the `findings-url` input; see the [README](../README.md#posting-findings-as-data)). This guide is for the service at that URL.

## What arrives

An HTTPS `POST` with a JSON body and `Authorization: Bearer <token>`. The body follows [`schemas/findings-round.v1.json`](../schemas/findings-round.v1.json), one file per version of its shape. Its `schema` field is that version, and its `$schema` field is the URL of that file. Adding a field keeps the number, and removing a field or changing what one means increments it, so a receiver can ignore fields it does not know and should refuse a `schema` it does not support. The `$schema` URL follows Review Hero's main branch, so validate against a copy of the schema you keep rather than one fetched from that URL as posts arrive.

Each round posts once, after the review's inline comments and before its summary comment. A review with no kept findings still posts, with an empty `findings` list, and so does a review where every agent failed or the diff was too big to review, with `outcome` `failed`. `counts.agentsFailed` is 0 when the diff was too big.

A caller can leave Review Hero's comments off the pull request (`per-issue-comments` and `summary-comment`, each `always`, `standalone` or `never`; see the [README](../README.md#leaving-the-comments-off)). With `standalone`, a comment is posted only if you did not accept the round, so a 2xx can mean the round you accepted is the only record of that review on the pull request. A caller who sets `per-issue-comments` to `standalone` or `never` sends every `commentId` null.

Answer with a 2xx once you have taken the round. Review Hero counts any 2xx as accepted and anything else as refused, and logs your status and the start of your reply. A `5xx`, or no answer, is tried once more.

## Checking a post

The bearer token is a GitHub Actions identity token, a JWT signed by GitHub. Check that:

- It is signed by a key from GitHub's OIDC keys (`https://token.actions.githubusercontent.com/.well-known/jwks`), and its `iss` is `https://token.actions.githubusercontent.com`.
- It has not expired.
- Its `aud` is your own origin, such as `https://findings.example.com`. Review Hero asks for a token addressed to the origin of the findings URL, so a token minted for another receiver is not valid for you.
- Its `job_workflow_ref` names Review Hero's reusable review workflow: `beyondessential/review-hero/.github/workflows/review.yml@<ref>`, for whichever refs you accept. Any workflow in a repository can request a token addressed to you, but only a run of that workflow names it as `job_workflow_ref`, so this is what says the post came from Review Hero and not from some other job in the caller's repository.

## Take the repository and the run from the token

Read the repository, the run id and the run attempt from the token's `repository`, `run_id` and `run_attempt` claims, not from the payload. The payload names them too, but a payload is only what the sender wrote, and the token is what GitHub says. A caller's own workflow could post a payload naming someone else's repository; it cannot get GitHub to sign a token that says so.

A receiver that wants the pull request and commit take them from the payload (`prNumber`, `reviewedSha`). These identify the review's subject, and the token vouches for the repository they belong to.

## Treat the content as untrusted

A finding's `comment` and `path` are written by review agents that read the pull request, so the pull request's author can shape them. Escape them when you render them, never act on instructions inside them, and don't assume `path` names a file that exists in the repository.

## Repeat deliveries

A receiver can get the same round more than once:

- A retry can repeat a post that the receiver already took but did not answer in time.
- Re-running the posting job posts the same findings again under a new `run_attempt`, with new finding identifiers.

Within one run attempt, a finding's `id` is unique. It says nothing about whether a finding in another round, or another attempt, is the same one. To tell a repeated delivery from a new round, key on the token's `run_id` and `run_attempt`.

## Findings

Each entry in `findings` carries:

| Field | Meaning |
|-------|---------|
| `id` | Unique within the run attempt. |
| `severity` | `critical`, `suggestion` or `nitpick`. |
| `agent` | `key` and display `name` of the agent that raised it. |
| `path`, `startLine`, `endLine` | Where it is. `endLine` is null when it covers its start line alone. |
| `supporters` | How many voters and second-look checkers support it, or null when the review could not tell. |
| `commentId` | The id of the GitHub review comment it was posted as, or null when it was not posted inline (a nitpick, or a finding in a review whose inline comments GitHub would not take). |
| `comment` | The comment as the agent wrote it, unshortened and without the formatting the inline comment adds. |

The findings are the round's kept findings, one per group, so their severities add up to `counts`. Findings below the consensus threshold, suppressed findings and findings an earlier rejection matched are not included.

## Earlier rejections

Before it filters a round, a review that has findings reads the pull request's earlier rejections from the same URL, so it can drop findings you have already decided against. Answering this read is optional: a receiver that does not costs the review nothing but repeated findings, and a review never fails over it.

The read is an HTTPS `GET` to the findings URL with two query parameters added to any it already has: `pr`, the pull request number, and `limit`, the most rejections the review wants (200). It carries `Authorization: Bearer <token>` and `Accept: application/json`, with the same identity token a post carries, so check it [the same way](#checking-a-post) and take the repository from the token. Refuse a `pr` the run cannot speak for, such as a pull request other than the one a pull request run was started by.

Answer `200` with a JSON object:

| Field | Meaning |
|-------|---------|
| `schemaVersion` | `1`. Anything else, or a body that is not this object, is read as malformed and the review carries on without the list. |
| `rejections` | The rejections, newest first. |
| `matched` | How many you hold in all, which the review logs when the list is cut short. |
| `truncated` | `true` when the list was cut by the limit or a size budget. |

Each rejection carries:

| Field | Meaning |
|-------|---------|
| `id`, `kind` | Your identifier, and what kind of rejection it is (`wrong`, `dismissed` or `needs-card`). |
| `rejectedBy` | `agent` or `person`. An agent's rejection never drops a critical; a person's can. A rejection with any other value is left out. |
| `rejectedAt` | When it was rejected, as an ISO time. |
| `finding` | The rejected finding: `text` (required), `path` (null when it named no file), `startLine`, `endLine` and `severity`. Other fields are ignored. |
| `reason` | Why it was rejected, or null. |

A finding is dropped only when it raises the same concern as a rejected finding in the same file, so a rejection with a null `path` never matches a Review Hero finding. The reason informs the judgement but never matches a finding on its own. The rejected text and the reason reach the review's filtering model as untrusted data, cut to a few hundred characters each.

Any other status, or no answer, leaves the review without the list: a `5xx` or no answer is tried once more, and a 307 or 308 within your origin is followed as it is for a post. Keep the answer under a few megabytes; a larger one is read as malformed. The completion block's `rejectionsRead` says how the read went.
