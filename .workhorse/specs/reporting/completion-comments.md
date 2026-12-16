---
id: CMPL
---

# Completion comments

When a review or auto-fix run ends, Review Hero posts a completion comment on the pull request.
Each completion comment names the commit the run worked on and carries a hidden, machine-readable block describing the run, so tools such as Workhorse can track Review Hero's state on a pull request without scraping the visible text.

Completion comments are:

- the review summary at the end of a review round
- the comment posted when a review could not complete because every agent failed
- the comment posted when the diff was too big to review
- the auto-fix comments for each way an auto-fix run ends: fixes applied, no file changes needed, partially completed, failed, and nothing to fix
- the save-suppressions comments: suppressions saved, no new suppressions, and save failed

## Reviewed commit

- [ ] The reviewed commit is the pull request's head commit as of the event that triggered the review.
- [ ] Triage takes the diff at the reviewed commit, so a push made while the review is queued or running does not change what the agents see.
- [ ] The review agents check out the reviewed commit.
- [ ] Inline review comments are anchored to the reviewed commit, including when the pull request has moved on by the time they are posted.

## Commits shown in the visible text

- [ ] Each commit is shown as its short SHA, linked to that commit within the pull request.
- [ ] The review summary names the reviewed commit on its header line, after the round.
- [ ] The review summary names the model the agents ran on at the end of its header line.
- [ ] The comment for a review where every agent failed names the reviewed commit.
- [ ] An auto-fix or save-suppressions comment names the commit the run started from.
- [ ] When the run pushed commits, the comment also names the new head it pushed, including when a failed run pushed partial fixes before stopping.

## Machine-readable block

- [ ] Every completion comment ends with exactly one HTML comment of the form `<!-- review-hero:completion {…} -->`, where `{…}` is a single-line JSON object.
- [ ] The block does not show when the comment is rendered on GitHub.
- [ ] No value in the JSON can end the HTML comment early: any `>` in a value is written as the JSON escape `\u003e`.
- [ ] The JSON carries only run metadata and counts, never finding or comment text.
- [ ] A review posts its summary comment, and so its completion comment, according to the caller's `summary-comment` setting (see `reporting/posting-findings.md`), and every other run posts one.
- [ ] A run posts at most one completion comment, so a run that concludes and then fails to report does not follow up with a second comment contradicting the first.
- [ ] A run that cannot post its full report still posts a short one carrying the block it concluded with, rather than nothing at all.
- [ ] The README documents every field and outcome in the block, for consumers.

### Telling Review Hero's own block apart

A completion comment quotes text from the pull request, and anyone who can comment there can write something block-shaped.

- [ ] Review Hero's own block is the last one in the comment, and everything it quotes from the pull request comes before it.
- [ ] Reading a comment takes the last block in the body, so quoted text cannot stand in for the run's own result.
- [ ] Text quoted from the pull request has block-shaped content replaced before it goes into a comment Review Hero posts. This covers finding text, file paths, and the local fix prompt, since a finding quotes the diff and so carries whatever anyone who can push to the branch wrote.
- [ ] The README tells consumers that a block is only Review Hero's when the comment was authored by the Review Hero app, since the block alone proves nothing.

### Fields

- [ ] `schema` is the integer version of the block's shape, starting at 1.
- [ ] Adding a field keeps the same `schema` number, and removing a field or changing what it means increments it.
- [ ] `kind` is `review`, `auto-fix`, or `save-suppressions`.
- [ ] `outcome` says how the run ended, from the set of outcomes for its `kind` (see below).
- [ ] `runUrl` links to the GitHub Actions run that posted the comment.
- [ ] `runId` and `runAttempt` are the GitHub Actions run id and run attempt that posted the comment, as integers.
- [ ] `reviewHero.ref` is the Review Hero ref the caller asked for (for example `v1`), and `reviewHero.sha` is the Review Hero commit that ref resolved to for the run.
- [ ] `reviewHero.sha` is null rather than a guess when the running copy of Review Hero is not its own checkout, so a copy installed inside another repository does not report that repository's commit.
- [ ] All SHAs in the block are full 40-character SHAs.

### Review

- [ ] `outcome` is `completed` when at least one agent returned results, and `failed` when every agent failed or the diff was too big to review.
- [ ] `reviewedSha` is the reviewed commit.
- [ ] `model` is the model the review agents ran on.
- [ ] `findingsPost` says how posting the round's findings went (see `reporting/posting-findings.md`): `accepted` when the receiver answered with a 2xx status, `refused` when it answered with any other status, `unreachable` when no answer came, `no-token` when the run could not get an identity token, `invalid-url` when the findings URL is not an `https` URL, and `error` when the run failed on its own side before the receiver could answer, such as failing to build the payload.
- [ ] `findingsPost` is left out when the review has no findings URL.
- [ ] `rejectionsRead` says how reading the pull request's earlier rejections went (see `review/earlier-rejections.md`): `answered` when the receiver answered with a list of rejections, `refused` when it answered with any other status or a redirect that is not followed, `unreachable` when no answer came, `no-token` when the run could not get an identity token, `invalid-url` when the findings URL is not an `https` URL, `malformed` when the receiver answered 200 with something other than a list of rejections, and `error` when the run failed on its own side before the receiver could answer.
- [ ] `rejectionsRead` is left out when the review read no rejections: when it has no findings URL, when every agent failed, or when it had no findings to filter.
- [ ] `counts` holds `agentsCompleted`, `agentsFailed`, `voters`, `critical`, `suggestion`, `nitpick`, `belowThreshold`, `suppressed`, `rejected`, and `secondLook`, matching the figures in the visible summary.
- [ ] `rejected` is the number of findings earlier rejections dropped, and 0 when the review read none.
- [ ] `secondLook` is the number of findings below the majority that a second look confirmed, and 0 when the review took none (see `review/agent-runs.md`).
- [ ] The shared library builds a review's result (`kind`, `outcome`, `reviewedSha`, and `counts`) from the review pipeline's outputs, so a consumer that runs the review itself gets the same figures as data.
- [ ] The hosted review's block is that same result with the run metadata added.
- [ ] The shared library reads a completion block back out of a comment body as data.

### Auto-fix

- [ ] `outcome` is `fixed` when fixes were pushed, `no-changes` when the run finished without needing file changes, `partial` when some fixes were pushed before the run failed, `failed` when the run failed without pushing, and `nothing-to-fix` when there were no unresolved review comments or CI failures to work on.
- [ ] `baseSha` is the commit the run started from, and `pushedSha` is the new head the run pushed, or `null` when it pushed nothing.
- [ ] A run that finishes its fixes saves suppressions from developer feedback before posting its comment, so `pushedSha` is the final head, including any suppressions commit.
- [ ] Saving suppressions is bounded, so however much developer feedback is waiting, it cannot hold up the comment: the run saves what it can in the time and reports that.
- [ ] The comment for such a run says how many suppressions were saved when it saved any, or that saving them failed.
- [ ] For `fixed` and `no-changes`, `counts` holds `reviewCommentsFixed`, `reviewCommentsSkipped`, `ciFailuresFixed`, `ciFailuresSkipped`, and `suppressionsSaved`, leaving out `suppressionsSaved` when saving suppressions failed.
- [ ] For `partial` and `failed`, `counts` holds `outstanding`, the number of review comments listed in the comment's local fix prompt.
- [ ] A run that failed before it could count its work leaves `counts` out, and leaves `baseSha` out if it failed before checking out a commit.

### Save suppressions

- [ ] A save-suppressions comment is posted when an auto-fix run had nothing to fix and saving suppressions was requested.
- [ ] `outcome` is `saved` when new suppressions were committed, `none` when there were no new suppressions to save, and `failed` when saving failed.
- [ ] `fixRequested` is `true` when an auto-fix had also been requested and found nothing to fix, and `false` when only saving suppressions was requested.
- [ ] `baseSha` is the commit the run started from, and `pushedSha` is the new head carrying the suppressions commit, or `null` when nothing was pushed.
- [ ] `counts.saved` is the number of suppressions committed, and `counts` is left out when saving failed.
