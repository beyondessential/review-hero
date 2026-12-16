/**
 * Review Hero — Orchestrator
 *
 * Reads the consensus outcome (the findings voter consensus and any second
 * look kept and dropped), filters against the pull request's earlier
 * rejections and suppression rules, deduplicates, and posts a consolidated PR
 * review via the GitHub API.
 *
 * Environment variables:
 *   GITHUB_TOKEN        — GitHub App token for posting reviews
 *   GITHUB_ACTIONS_TOKEN— Built-in Actions token (for unchecking the checkbox
 *                         without re-triggering the workflow)
 *   GITHUB_REPOSITORY   — owner/repo
 *   PR_NUMBER           — Pull request number
 *   REVIEWED_SHA        — PR head commit the agents reviewed
 *   REVIEW_HERO_REF     — Review Hero ref the caller asked for (optional)
 *   CONSENSUS_PATH      — Consensus outcome from the consensus step and any second look
 *   ARTIFACTS_DIR       — Agent result files, posted from without consensus when
 *                         there is no consensus outcome
 *   VOTERS              — Voters each agent ran, reported when there is no consensus outcome
 *   OVERSIZED_DIFF      — JSON from triage when the diff was too big to review (optional)
 *   AGENT_NAMES         — JSON map of agent key → display name
 *   APP_SLUG            — Slug of the GitHub App (e.g. "review-hero")
 *   SUPPRESSIONS_PATH   — Path to local suppressions YAML file (optional)
 *   GLOBAL_SUPPRESSIONS_PATH — Path to global suppressions YAML file (optional)
 *   DIFF_PATH           — The diff the agents reviewed, for the hunks an inline comment may
 *                         span (optional; without it comments sit on a finding's first line)
 *   FINDINGS_URL        — URL to post the round's findings to as JSON, and to read the pull request's
 *                         earlier rejections from (optional; empty posts and reads nothing)
 *   PER_ISSUE_COMMENTS, SUMMARY_COMMENT — Whether to post the inline review and the summary
 *                         comment: always (default), standalone (unless FINDINGS_URL's receiver
 *                         accepted the findings) or never
 *   GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT — The Actions run, named in completion blocks and posted findings
 *   ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN — Where GitHub Actions
 *                         issues the identity token the findings post and rejections read carry; set only when the
 *                         caller granted `id-token: write`
 *   OPENROUTER_API_KEY  — API key for the filtering model (optional)
 */

import { readFileSync } from "node:fs";
import { deliverFindings, findingsTarget, readRejections } from "./findings-post.mjs";
import { buildLocalFixPrompt } from "./local-fix-prompt.mjs";
import {
  findRejectedFindings,
  generateSuppressions,
} from "./learn-from-reactions.mjs";
import { createCompletionReporter, votersFromEnv } from "./lib.mjs";
import { outcomeWithoutConsensus } from "./consensus.mjs";
import {
  parseAgentResult,
  extractJsonArray,
  groupAllFindings,
  loadSuppressions,
  filterWithSuppressions,
  filterWithRejections,
  SUMMARY_HEADER,
  buildSummaryHeader,
  buildSummaryTable,
  buildReviewResult,
  buildRoundFindings,
  buildFindingsPayload,
  commentLines,
  nearestDiffLine,
  matchCommentIds,
  parseHunks,
  stripCompletionBlocks,
  createOpenRouterModelCaller,
} from "../src/index.mjs";

// ── Helpers ──────────────────────────────────────────────────────────────────

function getEnvOrThrow(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function loadAgentNames() {
  const raw = process.env.AGENT_NAMES;
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    console.warn("Failed to parse AGENT_NAMES, using empty map");
    return {};
  }
}

// ── Comment formatting ───────────────────────────────────────────────────────

function buildInlineComment(f, agentNames) {
  const agentName = agentNames[f.agent] ?? f.agent;
  return `**[${agentName}]** \`${f.severity}\`\n\n${f.comment}`;
}

function formatSize(bytes) {
  return bytes >= 1_000_000
    ? `${Number((bytes / 1_000_000).toFixed(1))} MB`
    : `${Math.ceil(bytes / 1000)} KB`;
}

/** The comment for a diff too big to review. Paths are the pull request author's text. */
// spec: RUN#oversized-diffs
function buildOversizedComment({ size, limit, largestFiles }) {
  const files = largestFiles
    .map((f) => `- \`${f.path.replace(/[`\r\n]/g, "")}\` (${formatSize(f.size)})`)
    .join("\n");
  return stripCompletionBlocks(
    `🦸 **Review Hero** skipped this PR because the diff is too big to review (${formatSize(size)}, limit ${formatSize(limit)}). Could it be split into smaller PRs?\n\nLargest files:\n${files}`,
  );
}

// ── GitHub API ───────────────────────────────────────────────────────────────

async function githubApi(endpoint, options = {}, { token } = {}) {
  token ??= getEnvOrThrow("GITHUB_TOKEN");
  const repo = getEnvOrThrow("GITHUB_REPOSITORY");
  const baseUrl = `https://api.github.com/repos/${repo}`;

  const response = await fetch(`${baseUrl}${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      ...options.headers,
    },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitHub API ${response.status}: ${body}`);
  }

  return response.json();
}

async function githubGraphQL(query, variables) {
  const token = getEnvOrThrow("GITHUB_TOKEN");
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitHub GraphQL ${response.status}: ${body}`);
  }

  const result = await response.json();
  if (result.errors) {
    throw new Error(`GraphQL errors: ${JSON.stringify(result.errors)}`);
  }
  return result.data;
}

async function resolvePreviousReviewHeroThreads(prNumber, botLogin) {
  const repo = getEnvOrThrow("GITHUB_REPOSITORY");
  const [owner, name] = repo.split("/");

  const data = await githubGraphQL(
    `query($owner: String!, $repo: String!, $pr: Int!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $pr) {
          reviewThreads(first: 100) {
            nodes {
              id
              isResolved
              comments(first: 1) {
                nodes {
                  author { login }
                }
              }
            }
          }
        }
      }
    }`,
    { owner, repo: name, pr: parseInt(prNumber) },
  );

  const threads = data.repository.pullRequest.reviewThreads.nodes;
  let resolved = 0;

  for (const thread of threads) {
    if (thread.isResolved) continue;
    const author = thread.comments.nodes[0]?.author?.login;
    // GraphQL returns login without "[bot]" suffix, REST includes it
    const botBase = botLogin.replace(/\[bot\]$/, "");
    if (author !== botLogin && author !== botBase) continue;

    try {
      await githubGraphQL(
        `mutation($threadId: ID!) {
          resolveReviewThread(input: { threadId: $threadId }) {
            thread { id }
          }
        }`,
        { threadId: thread.id },
      );
      resolved++;
    } catch (err) {
      console.warn(`Failed to resolve thread ${thread.id}: ${err.message}`);
    }
  }

  if (resolved > 0) {
    console.log(
      `Resolved ${resolved} previous Review Hero thread${resolved === 1 ? "" : "s"}`,
    );
  }
}

/**
 * Post the review and return it. A comment with a `startLine` spans from there
 * to its `line`.
 */
async function postReview(prNumber, commitSha, inlineComments) {
  const body = {
    commit_id: commitSha,
    event: "COMMENT",
    comments: inlineComments.map((c) => ({
      path: c.path,
      line: c.line,
      side: "RIGHT",
      ...(c.startLine !== undefined && { start_line: c.startLine, start_side: "RIGHT" }),
      body: c.body,
    })),
  };

  return githubApi(`/pulls/${prNumber}/reviews`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** Every comment of a review: posting a review returns the review, not its comments. */
async function listReviewComments(prNumber, reviewId) {
  const comments = [];
  for (let page = 1; ; page++) {
    const batch = await githubApi(
      `/pulls/${prNumber}/reviews/${reviewId}/comments?per_page=100&page=${page}`,
    );
    comments.push(...batch);
    if (batch.length < 100) return comments;
  }
}

async function countPreviousRounds(prNumber) {
  let count = 0;
  for (let page = 1; ; page++) {
    const comments = await githubApi(
      `/issues/${prNumber}/comments?per_page=100&page=${page}`,
    );
    count += comments.filter((c) => c.body?.startsWith(SUMMARY_HEADER)).length;
    if (comments.length < 100) return count;
  }
}

async function postComment(prNumber, body) {
  await githubApi(`/issues/${prNumber}/comments`, {
    method: "POST",
    body: JSON.stringify({ body }),
  });
}

async function uncheckReviewHero(prNumber) {
  try {
    const pr = await githubApi(`/pulls/${prNumber}`);
    const body = pr.body;
    if (!body) return;

    const updated = body.replace(/\[x\](\s+\*\*Run Review Hero[^*\r\n]*\*\* <!-- #ai-review -->)/g, "[ ]$1");

    if (updated === body) return;

    // Use the built-in Actions token so the PATCH doesn't trigger a
    // pull_request.edited event (app tokens do, built-in tokens don't)
    const actionsToken = process.env.GITHUB_ACTIONS_TOKEN;
    await githubApi(
      `/pulls/${prNumber}`,
      { method: "PATCH", body: JSON.stringify({ body: updated }) },
      { token: actionsToken },
    );
    console.log("Unchecked Review Hero checkboxes");
  } catch (err) {
    console.warn(`Failed to uncheck checkbox: ${err.message}`);
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const prNumber = getEnvOrThrow("PR_NUMBER");
  // spec: CMPL#reviewed-commit
  const reviewedSha = getEnvOrThrow("REVIEWED_SHA");
  const consensusPath = getEnvOrThrow("CONSENSUS_PATH");
  const agentNames = loadAgentNames();
  const appSlug = process.env.APP_SLUG || "review-hero";
  const botLogin = `${appSlug}[bot]`;
  const suppressionsPath = process.env.SUPPRESSIONS_PATH || "";
  const apiKey = process.env.OPENROUTER_API_KEY || "";
  const repo = getEnvOrThrow("GITHUB_REPOSITORY");
  const completion = createCompletionReporter({ repo, prNumber });
  const reviewedLink = completion.link(reviewedSha);
  const findingsUrl = process.env.FINDINGS_URL || "";
  // spec: FPOST#replacing-the-comments
  const perIssuePolicy = commentPolicy("per-issue-comments", process.env.PER_ISSUE_COMMENTS);
  const summaryPolicy = commentPolicy("summary-comment", process.env.SUMMARY_COMMENT);
  // The inline review waits on the receiver's answer, so the findings go before it.
  const postsFirst = perIssuePolicy === "standalone" && Boolean(findingsTarget(findingsUrl));
  if (findingsTarget(findingsUrl) === undefined) {
    for (const [name, policy, what] of [
      ["per-issue-comments", perIssuePolicy, "the review's findings"],
      ["summary-comment", summaryPolicy, "the review's summary and completion block"],
    ]) {
      if (policy === "never") console.log(`::warning::${name} is never and there is no findings-url, so ${what} go nowhere`);
    }
  }

  // Posts the round's findings as data when the caller named a URL, and says
  // how that went for the completion block. Never throws.
  // spec: FPOST
  const deliver = (result, keptGroups, commentIds) =>
    deliverFindings({
      findingsUrl,
      payload: () => {
        const { runId, runAttempt, reviewHero } = completion.run;
        if (!runId || !runAttempt) throw new Error("GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT are not set");
        return buildFindingsPayload({
          repository: repo,
          prNumber: Number(prNumber),
          runId,
          runAttempt,
          reviewHero,
          result,
          findings: buildRoundFindings(keptGroups, agentNames),
          commentIds,
        });
      },
    });

  // The filtering stages reach the model through a caller-supplied function;
  // this repo backs it with OpenRouter. Null when no key is set, which
  // makes grouping and suppression keep every finding.
  const callModel = apiKey
    ? createOpenRouterModelCaller({ apiKey })
    : null;

  console.log(`Orchestrating AI review for PR #${prNumber}`);

  // ── Too big to review ─────────────────────────────────────────────────
  // Posted whatever `summary-comment` says: the receiver's copy of the round
  // has no findings, and cannot say why. Earlier review threads are left
  // alone, since nothing has looked at them again.
  // spec: RUN#oversized-diffs
  if (process.env.OVERSIZED_DIFF) {
    const skipped = buildReviewResult({ reviewedSha, agentsCompleted: 0, agentsFailed: 0, voters: 0 });
    const findingsPost = await deliver(skipped, [], []);
    const block = completion.block({ ...skipped, findingsPost });
    await postComment(prNumber, `${buildOversizedComment(JSON.parse(process.env.OVERSIZED_DIFF))}\n\n${block}`);
    console.log("Posted a comment: the diff is too big to review");
    await uncheckReviewHero(prNumber);
    return;
  }

  // ── Learn from reactions ──────────────────────────────────────────────
  // Before resolving old threads, check for thumbs-down reactions so we
  // can generate ephemeral suppression rules for this review cycle.
  let learnedSuppressions = [];
  if (apiKey) {
    try {
      const rejected = await findRejectedFindings(
        githubGraphQL,
        repo,
        prNumber,
        botLogin,
      );
      if (rejected.length > 0) {
        console.log(
          `Found ${rejected.length} thumbs-down reaction${rejected.length === 1 ? "" : "s"} on previous review`,
        );
        learnedSuppressions = await generateSuppressions(rejected, { apiKey });
        if (learnedSuppressions.length > 0) {
          console.log(
            `Generated ${learnedSuppressions.length} suppression${learnedSuppressions.length === 1 ? "" : "s"} from developer feedback`,
          );
        }
      }
    } catch (err) {
      console.warn(`Reaction learning failed: ${err.message}`);
    }
  }

  // Resolve previous Review Hero comments so they don't clutter the PR
  await resolvePreviousReviewHeroThreads(prNumber, botLogin);

  // ── Read the consensus outcome ────────────────────────────────────
  // The consensus step, and any second look after it, ran without the
  // GitHub token. When it left no outcome (it failed or ran out of time),
  // post from the agents' result files with every finding kept.
  let consensus;
  try {
    consensus = JSON.parse(readFileSync(consensusPath, "utf-8"));
  } catch (err) {
    console.log(
      `::warning::No consensus outcome (${err.message}); posting every agent finding without consensus`,
    );
    consensus = outcomeWithoutConsensus(
      process.env.ARTIFACTS_DIR || "",
      votersFromEnv(),
    );
  }
  const { agentsCompleted, agentsFailed } = consensus;
  const voterCount = consensus.voters;
  const secondLook = consensus.secondLook ?? 0;

  if (agentsCompleted === 0) {
    const failed = buildReviewResult({
      reviewedSha,
      agentsCompleted,
      agentsFailed,
      voters: voterCount,
      model: process.env.AGENT_MODEL,
    });
    // spec: FPOST#when-a-review-posts
    const findingsPost = await deliver(failed, [], []);
    if (shouldPost("summary-comment", summaryPolicy, findingsPost)) {
      const block = completion.block({ ...failed, findingsPost });
      await postComment(
        prNumber,
        `🦸 **Review Hero** was requested${reviewedLink ? ` for ${reviewedLink}` : ""} but could not complete — all agents failed. Check the workflow logs for details.\n\n${block}`,
      );
    }
    // A review nobody did must not show as a passing check.
    // spec: RUN#posting
    console.log("::error::Every review agent failed, so nothing was reviewed");
    process.exitCode = 1;
    return;
  }

  let findings = consensus.kept;
  let allDroppedFindings = consensus.dropped;

  // ── Drop what earlier rejections match ────────────────────────────────
  // Read from the findings URL only when there is something to filter, and
  // applied above and below consensus alike, so a rejected finding is posted
  // neither inline nor in the below-threshold list.
  // spec: REJ
  let rejectionsRead;
  let rejectedCount = 0;
  if (findings.length + allDroppedFindings.length > 0) {
    const read = await readRejections({ findingsUrl, prNumber });
    rejectionsRead = read?.status;
    if (read?.rejections.length > 0 && callModel) {
      const [above, below] = await Promise.all([
        filterWithRejections(findings, read.rejections, callModel),
        filterWithRejections(allDroppedFindings, read.rejections, callModel),
      ]);
      findings = above.kept;
      allDroppedFindings = below.kept;
      const rejected = [...above.rejected, ...below.rejected];
      rejectedCount = rejected.length;
      if (rejectedCount > 0) {
        console.log(`Dropped ${rejectedCount} finding(s) an earlier rejection matched`);
        for (const f of rejected) {
          console.log(`  rejected earlier: ${f.file}:${f.line} — ${f.comment.slice(0, 80)}`);
        }
      }
    } else if (read?.rejections.length > 0) {
      console.log("::warning::No filtering model key, so earlier rejections are not applied");
    }
  }

  // ── Apply suppression filter ──────────────────────────────────────────
  const globalSuppressionsPath = process.env.GLOBAL_SUPPRESSIONS_PATH || "";
  const localSuppressions = loadSuppressions(suppressionsPath);
  const globalSuppressions = loadSuppressions(globalSuppressionsPath);
  const allSuppressions = [...globalSuppressions, ...localSuppressions, ...learnedSuppressions];
  let suppressedCount = 0;

  if (allSuppressions.length > 0 && apiKey && findings.length > 0) {
    console.log(
      `Filtering against ${allSuppressions.length} suppression rule${allSuppressions.length === 1 ? "" : "s"} (${globalSuppressions.length} global, ${localSuppressions.length} local, ${learnedSuppressions.length} learned)`,
    );
    try {
      const { kept, suppressed } = await filterWithSuppressions(
        findings,
        allSuppressions,
        callModel,
      );
      suppressedCount = suppressed.length;
      if (suppressedCount > 0) {
        console.log(`Suppressed ${suppressedCount} finding(s)`);
        for (const f of suppressed) {
          console.log(`  suppressed: ${f.file}:${f.line} — ${f.comment.slice(0, 80)}`);
        }
      }
      findings = kept;
    } catch (err) {
      console.warn(`Suppression filter failed: ${err.message}`);
    }
  }


  // ── Phase 2: Cross-agent grouping ────────────────────────────────────
  // Group ALL findings (kept + dropped) across all agents.
  // Groups where any member passed consensus → post inline.
  // Groups where no member passed → show in dropdown.
  const { keptGroups, droppedGroups } = await groupAllFindings(
    findings,
    allDroppedFindings,
    callModel,
  );

  const result = buildReviewResult({
    reviewedSha,
    agentsCompleted,
    agentsFailed,
    voters: voterCount,
    model: process.env.AGENT_MODEL,
    keptGroups,
    droppedGroups,
    suppressedCount,
    rejectedCount,
    secondLook,
  });

  // The diff the agents saw says which of a finding's lines share a hunk.
  let hunks;
  try {
    hunks = process.env.DIFF_PATH ? parseHunks(readFileSync(process.env.DIFF_PATH, "utf-8")) : undefined;
  } catch (err) {
    console.warn(`Failed to read the diff, so inline comments sit on a finding's first line: ${err.message}`);
  }

  // Split kept groups by severity
  const inlineComments = [];
  const nitpicks = [];

  keptGroups.forEach((group, groupIndex) => {
    const f = group.representative;

    if (f.severity === "nitpick") {
      nitpicks.push(f);
    } else if (hunks && !hunks.has(f.file)) {
      // GitHub takes no inline comment on a file the diff does not touch, and
      // refuses the whole review over one, so it goes in the summary's table.
      nitpicks.push({ ...f, comment: `(${f.severity}, file not in the diff) ${f.comment}` });
    } else {
      // A finding on a line outside the diff sits on the nearest line in it,
      // and says where it points.
      const anchor = nearestDiffLine(f.file, f.line, hunks);
      const moved = anchor !== undefined && anchor !== f.line;
      inlineComments.push({
        path: f.file,
        ...(moved ? { line: anchor } : commentLines(f, hunks)),
        body: (moved ? `_About line ${f.line}, outside the diff._\n\n` : "") + buildInlineComment(f, agentNames),
        groupIndex,
      });
    }
  });

  // The GitHub comment each kept group was posted as, null for one not posted inline.
  const commentIds = keptGroups.map(() => null);

  // The receiver's answer decides whether the inline review is posted, so the
  // findings go before it, and none carries a comment id. A post that is not
  // accepted is not posted again once the comments are up.
  // spec: FPOST#replacing-the-comments
  let findingsPost;
  if (postsFirst) findingsPost = await deliver(result, keptGroups, commentIds);
  const postInline = inlineComments.length > 0 && shouldPost("per-issue-comments", perIssuePolicy, findingsPost);

  // Post inline review comments
  // Anchored to the reviewed commit even if the PR has moved on since, so the
  // comments sit on the code the agents actually saw.
  if (postInline) {
    try {
      let review;
      try {
        review = await postReview(prNumber, reviewedSha, inlineComments);
      } catch (err) {
        // A refused range costs every comment the review, so try once more
        // with each on its start line, the shape GitHub takes for any line
        // in the diff, before falling back to an issue comment.
        // spec: RUN#findings
        if (!inlineComments.some((c) => c.startLine !== undefined)) throw err;
        console.warn(`Inline review refused (${err.message}); trying once more with each comment on its first line`);
        for (const c of inlineComments) {
          if (c.startLine === undefined) continue;
          c.line = c.startLine;
          delete c.startLine;
        }
        review = await postReview(prNumber, reviewedSha, inlineComments);
      }
      console.log(`Posted ${inlineComments.length} inline review comments`);
      // Only posted findings carry comment ids, so only then are they worth a call.
      if (!postsFirst && findingsTarget(findingsUrl)) {
        try {
          const ids = matchCommentIds(inlineComments, await listReviewComments(prNumber, review.id));
          inlineComments.forEach((c, i) => {
            commentIds[c.groupIndex] = ids[i];
          });
        } catch (err) {
          console.warn(`Failed to list the review's comments, so findings carry no comment id: ${err.message}`);
        }
      }
    } catch (err) {
      console.error(`Failed to post inline review: ${err.message}`);
      const fallbackLines = inlineComments
        .map((c) => `**\`${c.path}:${c.startLine !== undefined ? `${c.startLine}-${c.line}` : c.line}\`**\n\n${c.body}`)
        .join("\n\n---\n\n");
      await postComment(
        prNumber,
        `🦸 **Review Hero** (could not post inline comments — showing here instead)\n\n${fallbackLines}`,
      );
    }
  }

  // After the inline review, so each finding posted inline names its comment,
  // and before the summary, whose completion block says how this went.
  // spec: FPOST#when-a-review-posts
  if (!postsFirst) findingsPost = await deliver(result, keptGroups, commentIds);

  // Build and post summary
  const postSummary = shouldPost("summary-comment", summaryPolicy, findingsPost);
  let round = null;
  if (postSummary) {
    try {
      round = (await countPreviousRounds(prNumber)) + 1;
    } catch (err) {
      console.warn(`Failed to count previous rounds: ${err.message}`);
    }
  }

  const summaryParts = [
    buildSummaryHeader({
      round,
      commitLink: reviewedLink,
      model: process.env.AGENT_MODEL,
      agentsCompleted,
      agentsFailed,
      counts: result.counts,
    }),
  ];

  // Show filtering stats when non-trivial filtering occurred
  const filtering = filteringLine({
    consensus,
    belowThreshold: droppedGroups.length,
    secondLook,
    suppressedCount,
    rejectedCount,
  });
  if (filtering) summaryParts.push(` | Filtering: ${filtering}`);

  if (keptGroups.length === 0) {
    summaryParts.push("\n\nNo issues found. Looks good!");
  }

  // Show dropped groups in a collapsed section
  if (droppedGroups.length > 0) {
    const sorted = [...droppedGroups].sort((a, b) => {
      const fa = a.representative, fb = b.representative;
      if (fa.file !== fb.file) return fa.file.localeCompare(fb.file);
      return fa.line - fb.line;
    });

    const droppedRows = sorted.map((group) => {
      const f = group.representative;
      const agentName = agentNames[f.agent] ?? f.agent;
      const shortComment =
        f.comment.length > 200 ? `${f.comment.slice(0, 197)}...` : f.comment;
      const escaped = shortComment
        .replace(/\\/g, "\\\\")
        .replace(/\|/g, "\\|")
        .replace(/\n/g, " ");
      return `| \`${f.file}:${f.line}\` | ${agentName} | \`${f.severity}\` | ${escaped} |`;
    }).join("\n");

    summaryParts.push(
      `\n\n<details>\n<summary>Below consensus threshold (${sorted.length} unique issue${sorted.length === 1 ? "" : "s"} not confirmed by majority)</summary>\n\n` +
      `| Location | Agent | Severity | Comment |\n|----------|-------|----------|---------|\n${droppedRows}\n\n</details>`,
    );
  }

  const nitpickTable = buildSummaryTable(nitpicks, agentNames);
  if (nitpickTable) {
    summaryParts.push(`\n\n${nitpickTable}`);
  }

  // Use representative comments for the local fix prompt
  const dedupedFindings = keptGroups.map((g) => ({
    file: g.representative.file,
    line: g.representative.line,
    comment: g.representative.comment,
  }));

  const localPrompt = buildLocalFixPrompt(dedupedFindings);
  if (localPrompt) {
    summaryParts.push(localPrompt);
  }

  // Everything above quotes the pull request one way or another — finding text,
  // file paths, the fix prompt. Strip anything block-shaped from the lot before
  // the genuine block goes on the end, so a new section can't reintroduce the
  // hole by forgetting to sanitise its own cells.
  // spec: CMPL#telling-review-heros-own-block-apart
  const body = stripCompletionBlocks(summaryParts.join("")) +
    `\n\n${completion.block({ ...result, findingsPost, rejectionsRead })}`;

  if (postSummary) {
    await postComment(prNumber, body);
    console.log("Posted summary comment");
  }

  // Uncheck the Review Hero checkbox so subsequent edits don't re-trigger
  await uncheckReviewHero(prNumber);
}

const COMMENT_POLICIES = ["always", "standalone", "never"];

/**
 * A comment input's value: `always` when it is unset, and also, with a warning,
 * when it is not one of the three values, so a mistake never silences a review.
 */
// spec: FPOST#replacing-the-comments
function commentPolicy(name, value) {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return "always";
  if (COMMENT_POLICIES.includes(trimmed)) return trimmed;
  console.log(`::warning::${name} is not one of ${COMMENT_POLICIES.join(", ")}, so it is treated as always`);
  return "always";
}

/**
 * Whether a comment is posted under `policy`, given how the findings post went
 * (`findingsPost` is a completion block value, undefined when nothing was posted).
 * Says in the log when it is not.
 */
// spec: FPOST#replacing-the-comments
function shouldPost(name, policy, findingsPost) {
  const post = policy === "always" || (policy === "standalone" && findingsPost !== "accepted");
  if (!post) {
    const why = policy === "standalone" ? `, findings post ${findingsPost}` : "";
    console.log(`Not posting the ${name === "summary-comment" ? "summary comment" : "inline review"}: ${name} is ${policy}${why}`);
  }
  return post;
}

// Only orchestrate when run directly, so the parsing helpers can be imported
// by tests without kicking off a full review run.
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

/**
 * The summary's consensus figure, or null with one voter. Only a vote that
 * happened is reported as one: consensus can fail for some agents, or be
 * skipped for all of them when its step left no outcome.
 */
// spec: RUN#voters
function consensusStat({ voters, unfiltered = [], kept, dropped }) {
  if (voters <= 1) return null;
  // Counted before suppression, which can empty an agent's findings. With no
  // findings at all there was nothing to vote on.
  const agents = new Set([...kept, ...dropped].map((f) => f.agent)).size;
  if (agents === 0) return null;
  if (unfiltered.length === 0) return `consensus ${voters} voters`;
  if (unfiltered.length >= agents) return `no consensus (${voters} voters)`;
  return `consensus ${voters} voters, not applied for ${unfiltered.length} agent${unfiltered.length === 1 ? "" : "s"}`;
}

/**
 * The summary's filtering figures, joined, or null when no filtering is worth
 * reporting.
 */
function filteringLine({ consensus, belowThreshold, secondLook, suppressedCount, rejectedCount }) {
  const stats = [];
  const consensusLine = consensusStat(consensus);
  if (consensusLine) stats.push(consensusLine);
  if (belowThreshold > 0) stats.push(`${belowThreshold} below threshold`);
  // spec: RUN#second-look
  if (secondLook > 0) stats.push(`${secondLook} confirmed on a second look`);
  if (suppressedCount > 0) stats.push(`${suppressedCount} suppressed`);
  // spec: REJ#dropping-a-finding
  if (rejectedCount > 0) stats.push(`${rejectedCount} rejected earlier`);
  return stats.length > 0 ? stats.join(", ") : null;
}

export { buildOversizedComment, parseAgentResult, extractJsonArray, buildSummaryHeader, consensusStat, filteringLine, commentPolicy, shouldPost };
