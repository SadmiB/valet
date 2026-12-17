export const meta = {
  name: 'ship-ticket',
  description: 'Drive one ticket (Linear, Jira, GitHub or GitLab issues) from design to a reviewed, tested, draft MR/PR (GitLab or GitHub) using multiple agents. Stops before merge.',
  whenToUse:
    'Ship a single ticket end-to-end with multiple agents. LAUNCH FROM THE TARGET CODE REPO ROOT, or pass {ticket, repo:"/abs/path"}. Platforms come as a pair: tracker (linear|jira|github|gitlab) + host (gitlab|github), default linear+gitlab; github/gitlab issues need the same host. E.g. Workflow({name:"ship-ticket", args:{ticket:"IN-2675", tracker:"linear", host:"github"}}) or args:{ticket:"#42", tracker:"github", host:"github"}. A bare string arg is a Linear id on GitLab. Pass dryRun:true to stop after Verify without touching the tracker or git host.',
  phases: [
    { title: 'Design', detail: 'assemble context (ticket + PP Brain + repo) and produce a vetted plan' },
    { title: 'Implement', detail: 'one agent implements the plan in a dedicated worktree, commit per step' },
    { title: 'Review', detail: 'parallel reviewers: correctness, security, contracts, test-coverage' },
    { title: 'Test', detail: 'run the suite, lint and typecheck; collect failures (concurrent with Review)' },
    { title: 'Address', detail: 'fix loop: each round fixes the still-open findings and failures, commit per fix (up to 3 rounds)' },
    { title: 'Verify', detail: 'scoped re-test and adversarial per-finding check; loops back to Address until clean or capped' },
    { title: 'Ship', detail: 'draft MR/PR, link and update the ticket; never merges' },
  ],
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------
const input = typeof args === 'string' ? { ticket: args } : (args || {})
if (!input.ticket) {
  throw new Error(
    'ship-ticket needs a ticket id. Call Workflow({name:"ship-ticket", args:{ticket:"IN-2675", tracker:"linear", host:"gitlab"}}) from the target repo root.'
  )
}
const DRY_RUN = input.dryRun === true

// ---------------------------------------------------------------------------
// Platforms: a ticketing system paired with a git host.
// Supported pairs: linear+gitlab (default), linear+github, jira+gitlab, jira+github,
// github+github, gitlab+gitlab. GitHub/GitLab issues only pair with their own host.
// ---------------------------------------------------------------------------
const TRACKER = (input.tracker || 'linear').toLowerCase()
const HOST = (input.host || 'gitlab').toLowerCase()
const TRACKERS = ['linear', 'jira', 'github', 'gitlab']
const HOSTS = ['gitlab', 'github']
if (!TRACKERS.includes(TRACKER)) throw new Error(`Unknown tracker "${TRACKER}". Use one of: ${TRACKERS.join(', ')}.`)
if (!HOSTS.includes(HOST)) throw new Error(`Unknown host "${HOST}". Use one of: ${HOSTS.join(', ')}.`)
if ((TRACKER === 'github' || TRACKER === 'gitlab') && TRACKER !== HOST) {
  throw new Error(`${TRACKER} issues only pair with ${TRACKER} as the git host (got host "${HOST}").`)
}

// Ticket id as given (IN-123, PROJ-45, #12, owner/repo#12, or an issue URL), and a
// branch-safe slug: "in-123" for key-style ids, "issue-12" for numbered issues.
const TICKET = TRACKER === 'linear' || TRACKER === 'jira' ? String(input.ticket).trim().toUpperCase() : String(input.ticket).trim()
const ISSUE_NUM = (TICKET.match(/(\d+)\/?$/) || [])[1]
const TICKET_SLUG = TRACKER === 'linear' || TRACKER === 'jira' ? TICKET.toLowerCase() : `issue-${ISSUE_NUM || 'x'}`

const HOST_INFO = {
  gitlab: {
    name: 'GitLab',
    cr: 'merge request',
    crShort: 'MR',
    cli: 'glab',
    auth: 'glab auth status',
    createDraft: (branch) =>
      `glab mr create --draft --source-branch ${branch} --target-branch <default-branch> --title "<title>" --description "<description>" --yes (or the GitLab MCP via ToolSearch)`,
  },
  github: {
    name: 'GitHub',
    cr: 'pull request',
    crShort: 'PR',
    cli: 'gh',
    auth: 'gh auth status',
    createDraft: (branch) =>
      `gh pr create --draft --head ${branch} --base <default-branch> --title "<title>" --body-file <file> (or the GitHub MCP via ToolSearch)`,
  },
}[HOST]
const CR = HOST_INFO.crShort
// Optional instance URLs from the valet platform pair (self-hosted GitLab/GitHub, the Jira site).
const HOST_URL = input.hostUrl || ''
const TRACKER_URL = input.trackerUrl || ''
const instanceNote = [
  HOST_URL ? `${HOST_INFO.name} instance: ${HOST_URL} (pass --hostname ${HOST_URL.replace(/^https?:\/\//, '')} to ${HOST_INFO.cli} if it is not the remote's host).` : '',
  TRACKER_URL ? `${TRACKER === 'jira' ? 'Jira site' : 'Tracker'}: ${TRACKER_URL}.` : '',
].filter(Boolean).join(' ')

const TRACKER_INFO = {
  linear: {
    name: 'Linear',
    trailer: `Refs: ${TICKET}`,
    access: 'the Linear MCP (ToolSearch "linear issue")',
    fetch: `Fetch ${TICKET} with the Linear MCP (ToolSearch "linear issue", e.g. get_issue and list_comments). Read its description, acceptance criteria, parent and sibling issues, and comments.`,
    update: `In Linear (Linear MCP via ToolSearch): add a comment on ${TICKET} summarizing the work and linking the ${CR}, and tick acceptance-criteria checkboxes that are genuinely met. Leave the ticket "In Progress": it moves to review when a human marks the ${CR} ready.`,
  },
  jira: {
    name: 'Jira',
    trailer: `Refs: ${TICKET}`,
    access: 'a Jira/Atlassian MCP (ToolSearch "jira issue") or an authenticated jira CLI',
    fetch: `Fetch ${TICKET} from Jira: use a Jira/Atlassian MCP (ToolSearch "jira issue") or an authenticated jira CLI. Read its description, acceptance criteria, parent/epic, linked issues and comments.`,
    update: `In Jira: add a comment on ${TICKET} summarizing the work and linking the ${CR}. Do not change the issue status or fields: a human moves it when the ${CR} is ready.`,
  },
  github: {
    name: 'GitHub Issues',
    trailer: `Refs: ${TICKET.startsWith('http') ? TICKET : TICKET.includes('#') ? TICKET : '#' + TICKET}`,
    access: 'the gh CLI (gh auth status) or the GitHub MCP',
    fetch: `Fetch the GitHub issue ${TICKET} with gh (gh issue view ${ISSUE_NUM} --comments, adding --repo <owner/repo> if the id names another repo; or the GitHub MCP). Read its body, task-list acceptance criteria, labels, linked issues and comments.`,
    update: `On the GitHub issue ${TICKET}: add a comment (gh issue comment) summarizing the work and linking the ${CR}. Tick task-list checkboxes in the issue body only for criteria that are genuinely met (gh issue edit --body-file). Do not close the issue and do not use closing keywords in the ${CR} that would close it on merge unless the issue says so.`,
  },
  gitlab: {
    name: 'GitLab Issues',
    trailer: `Refs: ${TICKET.startsWith('http') ? TICKET : TICKET.includes('#') ? TICKET : '#' + TICKET}`,
    access: 'the glab CLI (glab auth status) or the GitLab MCP',
    fetch: `Fetch the GitLab issue ${TICKET} with glab (glab issue view ${ISSUE_NUM} --comments, adding -R <group/project> if the id names another project; or the GitLab MCP). Read its description, task-list acceptance criteria, labels, linked issues and comments.`,
    update: `On the GitLab issue ${TICKET}: add a note (glab issue note) summarizing the work and linking the ${CR}. Tick task-list checkboxes in the description only for criteria that are genuinely met. Do not close the issue or change its labels.`,
  },
}[TRACKER]

// Optional explicit repo root. The session cwd is not guaranteed to be the target
// repo (and can reset across a session boundary), so when a path is given, the
// cwd-dependent agents (Design, Implement) are told to cd into it first. Review/
// Test/Address/Verify already use the absolute worktree path, so they need nothing.
const REPO = input.repo || ''
const repoNote = REPO
  ? `IMPORTANT: the target repo is at ${REPO}. The session cwd may be elsewhere, so cd into this exact path before ANY git or file command: cd ${REPO}`
  : ''

// First narrator line doubles as the run's title in /workflows and the task notification.
log(`ship-ticket ${TICKET}${REPO ? ' -> ' + REPO.replace(/\/+$/, '').split('/').pop() : ''} [${TRACKER}+${HOST}]${DRY_RUN ? ' (dry run)' : ''}`)

// Fan-out widths: bump these for a more thorough run.
const REVIEW_DIMENSIONS = [
  { key: 'correctness', focus: 'logic bugs, edge cases, error handling, null/empty cases, data integrity, concurrency, race conditions' },
  { key: 'security', focus: 'committed secrets/keys, authn/authz, injection, PII/GDPR exposure to third parties, input validation, unsafe deserialization' },
  { key: 'contracts', focus: 'public API/type contracts, breaking changes, DB migrations and rollback, backward/forward compatibility, event/schema changes' },
  { key: 'tests', focus: 'behavior changed but not covered by a meaningful test, weak assertions, missing failure-path tests, flaky patterns' },
]
const MAX_VERIFY = 6 // cap on per-finding adversarial verifiers

// Shared org rules every coding agent must honor (named, not pasted from CLAUDE.md).
const PP_RULES = `Peter Park rules you MUST follow:
- Search PP Brain FIRST for anything non-trivial: mcp__pp-brain__search_knowledge with BOTH query (3-8 terms) and prompt (full context). Name the entry you used. Numbers come from queries/tools, never from memory.
- Conventional commits, one logical step per commit, with a "${TRACKER_INFO.trailer}" trailer. NEVER use --no-verify. Let pre-commit/CI hooks run.
- End each commit message with the Co-Authored-By: Claude trailer from your session attribution guidance.
- Plan and validate only. Never change an environment: no terraform/tofu apply, destroy or import, no helm install/upgrade/uninstall, no kubectl apply/create/delete/patch/edit/scale/rollout, no writes to staging or production AWS, databases or queues. Read-only commands and terraform plan/validate are fine.
- Branch off the default branch, worktree/branch named "${TICKET_SLUG}-<short-slug>".
- Ticketing system: ${TRACKER_INFO.name}. Git host: ${HOST_INFO.name} (use the ${HOST_INFO.cli} CLI; call it a ${HOST_INFO.cr}, "${CR}").${instanceNote ? ' ' + instanceNote : ''}
- No em-dashes in any human-facing text. Write finished output, not requests for input.
- Anything customer-facing or any parker data (name, plate, contact, payment) is out of scope for autonomous change; flag it for a human instead.`

const findMcp = `Workflow agents reach MCP tools on demand: call ToolSearch with keywords (e.g. "${TRACKER} issue", "${HOST} ${HOST_INFO.cr}") to load a tool's schema before using it.`

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------
const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'One-line statement of what will be built' },
    repo: { type: 'string', description: 'Repository this ticket targets (best guess from ticket + cwd)' },
    branch: { type: 'string', description: `Branch name, "${TICKET_SLUG}-<slug>"` },
    approach: { type: 'string', description: 'The chosen implementation approach and why, including rejected alternatives' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          detail: { type: 'string' },
        },
        required: ['title', 'detail'],
      },
    },
    testStrategy: { type: 'string', description: 'How the change will be proven: commands + what to assert' },
    acceptanceCriteria: { type: 'array', items: { type: 'string' } },
    risks: { type: 'array', items: { type: 'string' } },
    brainEntriesUsed: { type: 'array', items: { type: 'string' } },
    readyToImplement: { type: 'boolean', description: 'false if the ticket is too ambiguous to implement safely' },
    blockers: { type: 'array', items: { type: 'string' }, description: 'Why not ready, if readyToImplement is false' },
  },
  required: ['summary', 'branch', 'approach', 'steps', 'testStrategy', 'acceptanceCriteria', 'readyToImplement'],
}

const IMPL_SCHEMA = {
  type: 'object',
  properties: {
    worktreePath: { type: 'string', description: 'Absolute path of the worktree where the branch lives' },
    branch: { type: 'string' },
    commits: { type: 'array', items: { type: 'string' }, description: 'Commit subjects created' },
    filesChanged: { type: 'array', items: { type: 'string' } },
    selfReport: { type: 'string', description: 'Honest note on what was done, what was stubbed, what is incomplete' },
    buildsLocally: { type: 'boolean' },
  },
  required: ['worktreePath', 'branch', 'commits', 'filesChanged', 'selfReport'],
}

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          dimension: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'integer' },
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          summary: { type: 'string' },
          failureScenario: { type: 'string', description: 'Concrete inputs/state -> wrong output/crash' },
          suggestedFix: { type: 'string' },
        },
        required: ['dimension', 'file', 'severity', 'summary', 'failureScenario'],
      },
    },
  },
  required: ['findings'],
}

const TEST_SCHEMA = {
  type: 'object',
  properties: {
    command: { type: 'string' },
    passed: { type: 'boolean' },
    failures: {
      type: 'array',
      items: {
        type: 'object',
        properties: { test: { type: 'string' }, message: { type: 'string' } },
        required: ['test', 'message'],
      },
    },
    lintClean: { type: 'boolean' },
    typecheckClean: { type: 'boolean' },
    notes: { type: 'string' },
  },
  required: ['command', 'passed', 'failures'],
}

const ADDRESS_SCHEMA = {
  type: 'object',
  properties: {
    fixes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          finding: { type: 'string' },
          file: { type: 'string' },
          commit: { type: 'string' },
          description: { type: 'string' },
        },
        required: ['finding', 'description'],
      },
    },
    unresolved: { type: 'array', items: { type: 'string' }, description: 'Findings deliberately not fixed, with reason' },
  },
  required: ['fixes', 'unresolved'],
}

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    resolved: { type: 'boolean', description: 'Is the finding genuinely fixed in the current branch?' },
    reasoning: { type: 'string' },
  },
  required: ['resolved', 'reasoning'],
}

const SHIP_SCHEMA = {
  type: 'object',
  properties: {
    mrUrl: { type: 'string', description: `URL of the draft ${HOST_INFO.cr}` },
    mrState: { type: 'string', enum: ['draft', 'none'] },
    trackerState: { type: 'string', description: `The ${TRACKER_INFO.name} state the ticket was moved to, or left at` },
    summary: { type: 'string' },
  },
  required: ['mrState', 'summary'],
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

// 1. DESIGN -----------------------------------------------------------------
phase('Design')
const plan = await agent(
  `You are the DESIGN agent for ${TRACKER_INFO.name} ticket ${TICKET}. Produce a concrete, vetted implementation plan.

${repoNote}

${findMcp}

Do, in parallel where possible:
0. Preflight access: confirm you can read ${TICKET} through ${TRACKER_INFO.access}, that "${HOST_INFO.auth}" succeeds, and that the repo's origin remote is on ${HOST_INFO.name} (git remote get-url origin). If any check fails, set readyToImplement=false and name the missing access under blockers; do not guess the ticket content.
1. ${TRACKER_INFO.fetch}
2. Search PP Brain (mcp__pp-brain__search_knowledge, query + prompt) for prior art, ADRs, runbooks, and any decision already made about this work. Do not contradict a prior commitment.
3. The local checkout may be on a stale or unrelated branch. First run: git fetch origin, then resolve the default branch (DEFAULT=$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@refs/remotes/origin/@@'); [ -z "$DEFAULT" ] && DEFAULT=main) and inspect files against origin/$DEFAULT (git show origin/$DEFAULT:<path>, git diff origin/$DEFAULT), not just the working tree. Explore the repo (you are at its root): find the files and patterns this change touches. Identify the repo name.

Then design the approach. Consider at least two options and state why you chose one. Keep the change small and single-purpose. Define the exact test commands and what they must assert. Propose a branch name "${TICKET_SLUG}-<short-slug>".

If the ticket is too ambiguous or under-specified to implement safely, set readyToImplement=false and list concrete blockers rather than guessing.

${PP_RULES}

Return the plan as structured output.`,
  { schema: PLAN_SCHEMA, phase: 'Design', effort: 'high' }
)

log(`Design: ${plan.summary} | branch ${plan.branch} | ${plan.steps.length} steps | ready=${plan.readyToImplement}`)
if (!plan.readyToImplement) {
  log('Ticket not ready to implement. Stopping before any code changes.')
  return { ticket: TICKET, stopped: 'not-ready', blockers: plan.blockers || [], plan }
}

// 2. IMPLEMENT (solo mutating agent; owns the worktree) ---------------------
phase('Implement')
const impl = await agent(
  `You are the IMPLEMENT agent for ${TICKET}. Implement the plan below.

${repoNote}

PLAN:
${JSON.stringify(plan, null, 2)}

Steps:
1. Resolve the repo's default branch (do NOT assume master):
     DEFAULT=$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@refs/remotes/origin/@@'); [ -z "$DEFAULT" ] && DEFAULT=$(git rev-parse --abbrev-ref HEAD)
   Create a dedicated worktree off the fresh default branch so the user's checkout stays clean:
     git fetch origin && git worktree add -b ${plan.branch} ../${plan.branch} origin/$DEFAULT
   Work entirely inside that worktree. Report its absolute path.
2. Implement the plan step by step. Commit per logical step with a conventional message and a "${TRACKER_INFO.trailer}" trailer. NEVER use --no-verify.
3. Run the local build/typecheck for the changed area to confirm it compiles. Do NOT run the full test suite here (a later stage owns that).
4. Be honest in selfReport about anything stubbed, skipped, or incomplete.

${PP_RULES}
${findMcp}

Return structured output including the absolute worktreePath.`,
  { schema: IMPL_SCHEMA, phase: 'Implement', effort: 'high' }
)
if (!impl || !impl.worktreePath) {
  log('Implement stage produced no worktree. Stopping.')
  return { ticket: TICKET, stopped: 'implement-failed', plan, impl }
}
log(`Implement: ${impl.filesChanged.length} files, ${impl.commits.length} commits in ${impl.worktreePath}`)

const WT = impl.worktreePath

// 3+4. REVIEW (fan-out) + TEST, all read-only, run concurrently -----------
log('Reviewing across dimensions and running the test suite in parallel')
const reviewThunks = REVIEW_DIMENSIONS.map((d) => () =>
  agent(
    `You are the ${d.key.toUpperCase()} reviewer for ${TICKET}. Review ONLY the changes on branch ${plan.branch}.

Worktree: ${WT}
Inspect the diff against the repo's default branch (resolve it, do not assume master):
  B=$(git -C ${WT} symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@refs/remotes/origin/@@'); git -C ${WT} diff origin/$B...HEAD

Focus strictly on: ${d.focus}

Report real, actionable findings only. For each, give a concrete failureScenario (inputs/state -> wrong result). Do not report style nits or anything outside your dimension. If the change is clean on your dimension, return an empty findings array.

${findMcp}`,
    { label: `review:${d.key}`, phase: 'Review', schema: REVIEW_SCHEMA, effort: 'high' }
  )
)

// Scope discipline, folded back from the IN-3013 run: a full-monorepo test pass in a fresh
// worktree drowns a small change in pre-existing env failures (missing .env, dropped
// testcontainers) and produces a false red. Test and re-test only what the branch changes.
const SCOPE_NOTE = `Scope discipline (important): run the project's own changed-scope gate, NOT the whole monorepo. In typescript-backends that gate is tools/get-changed-apps.sh (what pre-push uses); find the equivalent in other repos. Only run tests/lint/typecheck for packages this branch actually changes (git diff origin/<default-branch>...HEAD). Treat as PRE-EXISTING ENVIRONMENT NOISE, and put under notes rather than failures: errors in files byte-identical to the default branch, and failures caused by a missing .env, an unavailable testcontainer, or a dropped sandbox DB connection. The failures array must contain ONLY real regressions introduced by this branch.`

const testThunk = () =>
  agent(
    `You are the TEST agent for ${TICKET}. In the worktree ${WT}, run the project's test suite plus lint and typecheck for the changed scope.

Test strategy from the plan: ${plan.testStrategy}

${SCOPE_NOTE}

Discover the right commands from the repo (package.json scripts, Makefile, pnpm/turbo, go test, pytest, terraform fmt/validate, etc.). Report exactly which command you ran, whether it passed, and every real-regression failure with its message. Set lintClean/typecheckClean. Do not fix anything.`,
    { label: 'test:suite', phase: 'Test', schema: TEST_SCHEMA }
  )

const [testResult, ...reviewResults] = await parallel([testThunk, ...reviewThunks])

const findings = reviewResults
  .filter(Boolean)
  .flatMap((r) => r.findings || [])
  .filter((f) => f.severity === 'blocker' || f.severity === 'major') // minor findings are noise for the ship gate
const allFindingsCount = reviewResults.filter(Boolean).reduce((n, r) => n + (r.findings || []).length, 0)
// A test agent that returned nothing is a failure, never green.
const failuresOf = (r) =>
  !r ? [{ test: '(test agent returned no result)', message: 'No test evidence; treat as failed and re-run.' }]
  : r.passed === false ? r.failures || [] : []
const testFailures = failuresOf(testResult)

log(
  `Review: ${allFindingsCount} findings (${findings.length} blocker/major). ` +
    `Tests: ${testResult ? (testResult.passed ? 'green' : testFailures.length + ' failing') : 'no result (counted as failed)'}.`
)

// 5+6. ADDRESS <-> VERIFY loop ---------------------------------------------
// Iterate fix -> verify until the branch is clean or we hit the round cap, instead of a single
// pass (feedback from the IN-3013 run). Each round: one solo ADDRESS agent fixes the still-open
// findings and failures, then a scoped re-test plus one adversarial verifier per open finding
// re-checks and recomputes what is still open. Scoped tests keep env noise from spinning the loop.
const MAX_ADDRESS_ROUNDS = 3
let openFindings = findings.slice()
let openFailures = testFailures.slice()
let reTest = testResult
let round = 0
let greenAndClean = openFindings.length === 0 && openFailures.length === 0

if (greenAndClean) {
  log('Clean after review: no blocker/major findings and tests green. Running one confirming verify.')
}

while (true) {
  // ADDRESS: only when something is open; solo mutating agent so no parallel file conflicts.
  if (openFindings.length || openFailures.length) {
    round++
    phase('Address')
    const address = await agent(
      `You are the ADDRESS agent (round ${round} of up to ${MAX_ADDRESS_ROUNDS}) for ${TICKET}. Fix the still-open issues below in the worktree ${WT} on branch ${plan.branch}.

STILL-OPEN BLOCKER/MAJOR FINDINGS:
${JSON.stringify(openFindings, null, 2)}

STILL-FAILING TESTS (real regressions only):
${JSON.stringify(openFailures, null, 2)}

For each item: make the smallest correct fix, commit it (conventional message, "${TRACKER_INFO.trailer}" trailer, never --no-verify). Re-run the relevant scoped tests locally to confirm your fix. If you deliberately do NOT fix something (false positive, or genuinely pre-existing / out of scope), record it under unresolved with a clear reason rather than silently skipping it; a verifier re-checks whatever is left this round.

${PP_RULES}
${findMcp}`,
      { label: `address:round-${round}`, phase: 'Address', schema: ADDRESS_SCHEMA, effort: 'high' }
    )
    log(`Address round ${round}: ${address ? address.fixes.length : 0} fixes, ${address ? address.unresolved.length : 0} left unresolved`)
  }

  // VERIFY: scoped re-test + one adversarial verifier per still-open finding.
  phase('Verify')
  const toVerify = openFindings.slice(0, MAX_VERIFY)
  const notVerified = openFindings.slice(MAX_VERIFY)
  if (notVerified.length) {
    log(`Verifying ${MAX_VERIFY} of ${openFindings.length} open findings this round; the other ${notVerified.length} stay open and go first next round.`)
  }
  const verifyThunks = [
    () =>
      agent(
        `You are the re-TEST agent for ${TICKET}. In worktree ${WT}, re-run the changed-scope tests, lint and typecheck after the Address stage. Report the command, pass/fail, and remaining real-regression failures.

${SCOPE_NOTE}

Do not fix anything.`,
        { label: `verify:tests:round-${round}`, phase: 'Verify', schema: TEST_SCHEMA }
      ),
    ...toVerify.map((f) => () =>
      agent(
        `You are an adversarial VERIFIER for ${TICKET}. A reviewer raised this finding:

${JSON.stringify(f, null, 2)}

Inspect the CURRENT state of branch ${plan.branch} in worktree ${WT}: resolve the default branch (B=$(git -C ${WT} symbolic-ref refs/remotes/origin/HEAD | sed 's@refs/remotes/origin/@@')), run git -C ${WT} diff origin/$B...HEAD, and read the files. Decide whether the finding is genuinely resolved now. Try to prove it is NOT fixed: reconstruct the failureScenario against the current code. Set resolved=false if you can still trigger it or if you are unsure. Be skeptical.`,
        { label: `verify:${f.dimension}:round-${round}`, phase: 'Verify', schema: VERDICT_SCHEMA }
      )
    ),
  ]
  const vres = await parallel(verifyThunks)
  reTest = vres[0]
  const verdicts = vres.slice(1)
  openFailures = failuresOf(reTest)
  // A missing verdict is not a resolution; unverified findings stay open.
  openFindings = notVerified.concat(toVerify.filter((f, i) => !verdicts[i] || !verdicts[i].resolved))
  greenAndClean = openFailures.length === 0 && openFindings.length === 0
  log(
    `Verify round ${round}: tests ${reTest ? (reTest.passed ? 'green' : openFailures.length + ' failing') : 'no result (counted as failed)'}, ` +
      `${openFindings.length} findings still open. ${greenAndClean ? 'CLEAN' : round >= MAX_ADDRESS_ROUNDS ? 'stopping (round cap)' : 'looping'}.`
  )

  if (greenAndClean || round >= MAX_ADDRESS_ROUNDS) break
}

const unresolvedFindings = openFindings
const stillFailing = openFailures
if (!greenAndClean) {
  log(`Address loop stopped after ${round} round(s) with ${stillFailing.length} failing test(s) and ${unresolvedFindings.length} open finding(s); handing to a human.`)
}

// 7. SHIP: draft MR/PR + ticket update. Never merges. ------------------------
if (DRY_RUN) {
  log(`dryRun: stopping before touching ${HOST_INFO.name}/${TRACKER_INFO.name}.`)
  return {
    ticket: TICKET,
    tracker: TRACKER,
    host: HOST,
    branch: plan.branch,
    worktree: WT,
    findings: allFindingsCount,
    blockerMajor: findings.length,
    testsGreen: !!(reTest && reTest.passed),
    verifyClean: greenAndClean,
    addressRounds: round,
    unresolved: unresolvedFindings.map((f) => f.summary),
    shipped: false,
  }
}

phase('Ship')
const ship = await agent(
  `You are the SHIP agent for ${TICKET}. Open a DRAFT ${HOST_INFO.cr} on ${HOST_INFO.name} for branch ${plan.branch} from worktree ${WT}. DO NOT MERGE and DO NOT mark it ready: a human owns the review/merge gate.

1. Push the branch (git -C ${WT} push -u origin ${plan.branch}).
2. Create a DRAFT ${CR}: ${HOST_INFO.createDraft(plan.branch)}. Title from the ticket; description should cover what/why, the plan summary, review findings addressed, and link ${TRACKER_INFO.name} ticket ${TICKET}. Under "Testing", say exactly what ran (scoped tests, lint, type-check, terraform plan/validate) AND a "Not exercised" list: nothing was deployed, booted or applied, and name what a human still has to check (integration/e2e paths, staging behavior, migrations against real data, infra apply). End the MR description with:
   🤖 Generated with [Claude Code](https://claude.com/claude-code)
3. ${TRACKER_INFO.update}
4. Verify gate result: tests ${reTest && reTest.passed ? 'GREEN' : 'NOT GREEN'}; ${unresolvedFindings.length} findings still open.
   - If NOT CLEAN, make the comment clearly flag what still needs a human: ${JSON.stringify([...stillFailing.map((f) => f.test), ...unresolvedFindings.map((f) => f.summary)])}.

${PP_RULES}
${findMcp}

Report the ${CR} url and the ${TRACKER_INFO.name} state you set or left.`,
  { schema: SHIP_SCHEMA, phase: 'Ship', effort: 'high' }
)

return {
  ticket: TICKET,
  tracker: TRACKER,
  host: HOST,
  branch: plan.branch,
  worktree: WT,
  mr: ship.mrUrl || null,
  mrState: ship.mrState,
  trackerState: ship.trackerState || null,
  findings: allFindingsCount,
  blockerMajor: findings.length,
  testsGreen: !!(reTest && reTest.passed),
  verifyClean: greenAndClean,
  addressRounds: round,
  unresolved: unresolvedFindings.map((f) => f.summary),
  summary: ship.summary,
}
