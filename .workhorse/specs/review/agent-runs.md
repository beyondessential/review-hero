---
id: RUN
---

# Review agent runs

A review runs as two GitHub Actions jobs.
The review job runs triage, every review agent and each of its voters, consensus and the second look; the posting job then posts the result.
The agents spend their time waiting on the model, so one runner carries them all as concurrent processes, and the shared setup happens once per review.
Posting runs apart from them, so the GitHub App token never exists on a runner the agents ran on.

## The review job

- [ ] The review job runs triage, the review agents, consensus and the second look in turn.
- [ ] The review job runs on the workflow's `runner` input, which defaults to `ubuntu-latest`.
- [ ] An event that cannot start a review skips the job without starting a runner: a pull request action other than opened, reopened or edited in checkbox mode, or a description with no ticked Review Hero checkbox.
- [ ] The exact checkbox match runs as the job's first step, and a mismatch ends the job before any setup.
- [ ] Every description the exact match accepts also passes the job's skip condition, so a ticked checkbox always starts a review.
- [ ] Checkouts, dependency installs and the Claude CLI install happen once per review job.
- [ ] The Claude CLI installed is the newest release published at least a week before the review, its dependencies included, so a broken or compromised release has time to be caught before a review runs it.
- [ ] A review keeps its working files where the runner empties them for every job, so a reused runner never reads one review's results, consensus or rules into the next.
- [ ] Consensus has a time limit of its own, and when it leaves no outcome the orchestrator posts every agent finding without consensus, with a warning in the job log.
- [ ] Consensus or a second look failing or running out of time does not fail the review job, since the review still posts.
- [ ] The agents have a time limit inside the job's, so the review job still hands its results on when agents run long.
- [ ] Every step that reaches the network or a model has a time limit of its own, and each job's limit covers its steps, so a hung step cannot keep a review from posting.
- [ ] A review job running on `ubuntu-slim` warns in the job log that the runner stops a job at 15 minutes.
- [ ] The agents and the second look each work to a deadline a little inside their time limit: every process stops by it, so its result is written before the limit is reached.
- [ ] A fresh run for a crashed or empty voter starts only when at least half a voter's time limit is left before the deadline, judged when it would start.
- [ ] An agent process due to start with no time left before its deadline does not start, and is recorded as not started.
- [ ] An agent process stopped at its time limit is stopped along with every process it spawned.
- [ ] The job keeps running while agent processes wait out a provider pause, even with none running.
- [ ] An agent whose prompt cannot be read is left out with a warning, and the other agents still run.

## Posting

- [ ] The posting job runs after the review job, on `ubuntu-slim`, even when the review job failed, and posts from whatever results it handed on.
- [ ] The review job hands on its results, consensus outcome, logs and the diff the agents were shown as one artifact, which the posting job reads only as data.
- [ ] The posting job checks out review-hero and the trusted caller config afresh, at the commits the review job recorded before any agent ran, so nothing written on the review job's runner runs in it.
- [ ] The posting job reads suppressions from its own trusted checkout.
- [ ] When the review job handed on no results, the posting job reports that every agent failed.
- [ ] A review where every agent failed fails the posting job once it has reported, so it never shows as a passing check.

## Oversized diffs

A diff too big for the model fails every agent, so a review checks the size first and says so instead.

- [ ] Triage measures the diff after ignored files are stripped, before any model call.
- [ ] A diff over the limit runs no agents, consensus or second look.
- [ ] The limit is the caller config's `max_diff_kb`, 2000 by default, and a value that is not a positive number is warned about and treated as the default.
- [ ] The pull request gets a comment giving the diff's size and the limit, suggesting it is split into smaller pull requests, and listing the largest files in the diff.
- [ ] The comment is posted whatever `summary-comment` is set to.
- [ ] The comment's completion block and the findings post report the round as `failed` with no agent runs, so a receiver needs no new outcome.
- [ ] The review unticks the Review Hero checkbox, leaves earlier review threads as they were, and does not fail the check.

## Findings

- [ ] A finding names its file, its start line and, when it covers more than one line, its end line.
- [ ] A finding with no end line, or with an end line before its start line, covers its start line alone.
- [ ] An inline comment spans its finding's lines when the start and end line lie in the same hunk of the diff, and otherwise sits on the start line alone.
- [ ] When GitHub refuses a review that has comments spanning several lines, the review is posted once more with every comment on its start line before falling back to an issue comment.
- [ ] Every stage that splits a diff by file reads each file's path the same way, decoding a path git quotes.
- [ ] A group of findings merged across agents takes its representative's location.

## Voters

- [ ] Triage sets the number of voters each agent runs for the review, the same for every agent.
- [ ] A diff under 100 changed lines runs one voter per agent, so its findings skip consensus.
- [ ] A diff of 100 or more changed lines runs the `voters` input's count of voters per agent.
- [ ] The voter count never exceeds 10.
- [ ] A finding survives consensus when a strict majority of the review's voter count reports it, with voters that contributed nothing still counting toward that number.
- [ ] A kept finding's voter count is the number of distinct voters whose findings consensus grouped with it, a finding without a voter and another kept finding counting for none, counted from the group's members rather than taken from the consensus model's reply, plus any checkers that confirmed it on a second look.
- [ ] A kept finding whose group, as consensus gave it, has fewer distinct voters than the majority has no voter count, since the grouping contradicts the finding being kept.
- [ ] With one voter per agent, each finding's voter count is 1.
- [ ] In a review with more than one voter per agent, a finding kept because consensus could not be applied to its agent has no voter count.
- [ ] A group of findings merged across agents takes its representative's voter count, or, when its representative is a finding consensus dropped, the highest voter count among its members.
- [ ] Posted findings carry their voter count (see `reporting/posting-findings.md`).
- [ ] The completion block's `counts.voters` is the voter count the review ran with (see `reporting/completion-comments.md`).
- [ ] The review summary's filtering line reports consensus only where it filtered findings: it says when consensus was not applied for some agents, "no consensus" when it was applied for none, and nothing about consensus when no agent had findings.

## Concurrency

- [ ] Agent processes start while the runner's memory use stays at or under 80%, counting for the next process, and for each running one still below it, the largest footprint an agent process has reached so far in the review.
- [ ] An agent process's footprint is the memory of its whole process tree, measured while it runs.
- [ ] An agent process is assumed to need at least a fixed allowance, whatever has been measured so far, since the first measurement comes before a process has grown.
- [ ] When an agent process reports that the provider is rate limiting or overloaded, no new process starts for the retry delay the provider asked for, and the number allowed to run drops below the number running at that moment.
- [ ] Each agent process that finishes without having been rate limited raises that number by one.
- [ ] `concurrency` is an optional workflow input capping how many agent processes run at once, with no cap by default.
- [ ] Where the runner's memory cannot be read and `concurrency` is not set, at most eight agent processes run at once, with a warning in the job log.
- [ ] Outside a provider pause, one agent process always runs while work is waiting, whatever the other limits say.
- [ ] Work starts in the order it was queued.

## Prompts

- [ ] Every voter of an agent sends a byte-identical prompt.
- [ ] The PR title appears in a prompt on a single line, whatever line breaks it holds.

## Wrap-up, retries and replacements

- [ ] A voter that hits its turn cap, or answers without a findings array, is resumed once and asked for its findings.
- [ ] A wrap-up has a short time limit of its own.
- [ ] A voter whose process exits abnormally is retried once, from scratch.
- [ ] A voter that still has no usable findings after its wrap-up is replaced once by a fresh voter.
- [ ] A voter left without usable findings after its retry or replacement contributes nothing, and the review carries on.
- [ ] A voter that produced no result of its own, whether it timed out, crashed, failed unexpectedly or never started, has its result recorded as failed, so it counts as a failed agent run.
- [ ] A voter or checker stopped at its time limit after it had already answered counts by its answer.
- [ ] Each voter's result is written as soon as it finishes, so results from finished voters survive a later failure in the job.
- [ ] An unexpected error in one voter costs only that voter.

## Second look

Where voters disagree, the review takes a second look before posting: fresh checkers judge the contested findings, and their verdicts count as votes.

- [ ] Consensus runs as its own step after the agents finish, before the GitHub App token is created.
- [ ] While grouping an agent's findings, the consensus model names its contested areas: parts of the code where findings below the majority suggest a real problem worth a second look.
- [ ] An agent has at most three contested areas.
- [ ] A consensus reply that cannot be read whole still filters findings when its list of kept findings is complete, names no contested areas, leaves its kept findings without a voter count, and says so in the job log.
- [ ] Every finding in a contested area belongs to a group below the majority.
- [ ] A review that runs one voter per agent has no consensus, so no second look.
- [ ] Each contested area gets as many checkers as a finding from a single voter needs to reach the majority.
- [ ] A checker is a fresh run of the area's agent, given the diff and the area's findings, which reads the code with the same read-only tools and confirms or rejects each finding.
- [ ] A checker sees each finding's text and location, not which voters reported it.
- [ ] A finding below the majority is kept when its voters and the checkers confirming it together reach the majority.
- [ ] A review takes at most one second look.
- [ ] Checkers start under the same memory, provider and `concurrency` limits as voters, use the same wrap-up, and have a time limit of their own inside the job's.
- [ ] Each contested area's verdicts are saved as soon as its checkers finish, so areas settled before a second look fails or runs out of time still count, and the rest stand as consensus left them.
- [ ] A verdict counts only when it names a finding by its number; anything else is a rejection.
- [ ] The review summary's filtering line says how many findings a second look confirmed, when it confirmed any.
- [ ] The completion block's `counts.secondLook` is the number of findings a second look confirmed (see `reporting/completion-comments.md`).

## Credentials

- [ ] Agent processes run with no GitHub token in their environment.
- [ ] Agent processes load no settings, hooks, MCP servers or skills from the pull request's checkout.
- [ ] The GitHub App token is created only in the posting job, just before the orchestrator posts.
- [ ] Only the posting job can request a GitHub Actions identity token: the review job's permissions leave it out whatever the caller grants, so no agent process can request one.
- [ ] The pull request checkout the agents read holds no stored credentials.

## Logs

- [ ] The job log has a line when each agent process starts.
- [ ] Each agent process's output appears in the job log as its own collapsible group, written when that process finishes.
- [ ] Text from the model or the CLI never runs as a workflow command in the job log: command processing is off inside each process's group, and a model's label written on a single log line stays on that line.
- [ ] The job summary has a table of every agent process, with its agent, voter, attempt, time waiting to start, time running, peak memory, API retries, turns used, prompt cache use and outcome.
- [ ] The job log says why further agent processes are being held back whenever the reason changes.
- [ ] A voter's row covers its wrap-up as well, with turns and cache use summed over both.
- [ ] The job summary gains each row as its process settles, so it survives the agents being stopped at their time limit.

## Documentation

- [ ] The README documents the review and posting jobs, the `runner` default, the `concurrency` input, how the voter count follows the diff, and the second look.
- [ ] The README warns that `ubuntu-slim` caps a job at 15 minutes, which every agent in the review job has to fit within.
