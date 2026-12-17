export const meta = {
  name: 'review-mr',
  description: 'Review one GitLab MR with a panel of expert profiles (DevOps, Cloud, Security, Tester, Developer, Terraform, TypeScript, AWS, Critical Thinker with PP Brain), verify each finding, return a verdict.',
  whenToUse:
    'Multi-profile review of a GitLab merge request. Run /review-mr with no args inside a repo to review the MR of the current branch. args: "group/project!123" or an MR URL, or {mr, profiles?: ["security","terraform",...] | "all", post?: true, runTests?: true, repo?: "/abs/local/clone"}. Profiles are auto-picked from the diff unless given. Read-only by default; runTests:true lets the tester run scoped tests (executes MR code with your credentials). post:true stages GitLab DRAFT notes only (never published).',
  phases: [
    { title: 'Scope', detail: 'fetch MR, check out its head, pick relevant profiles' },
    { title: 'Review', detail: 'one reviewer per profile, in parallel' },
    { title: 'Verify', detail: 'a skeptic tries to refute each blocker/major finding' },
    { title: 'Synthesize', detail: 'dedupe across profiles, rank, verdict' },
    { title: 'Stage', detail: 'optional: inline GitLab draft notes, unpublished' },
  ],
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------
const input = typeof args === 'string' ? { mr: args } : (args || {})
// No MR given: resolve the open MR for the current branch of REPO (or the session cwd).
const MR = input.mr || ''
const POST = input.post === true
const REPO = input.repo || ''
// Running the MR's code (tests, installs, builds) executes unreviewed code with the
// reviewer's own credentials, so it is opt-in.
const RUN_TESTS = input.runTests === true

// ---------------------------------------------------------------------------
// Reviewer profiles. `appliesTo` guides auto-selection; `focus` is the checklist;
// `brain` names PP Brain entries the reviewer should pull first.
// ---------------------------------------------------------------------------
const PROFILES = {
  developer: {
    title: 'Developer',
    appliesTo: 'any application code change',
    focus: `logic bugs, edge cases, null/empty inputs, error handling, concurrency and races, idempotency, data integrity, naming and readability that hides bugs, dead code, duplicated logic that should reuse an existing helper, misleading or stale comments, MR description vs actual diff (changeset accuracy).`,
    brain: 'baseline-code-review, mr-review-guidelines-code-quality-checklist',
  },
  typescript: {
    title: 'TypeScript Engineer',
    appliesTo: '*.ts, *.tsx, *.mts, package.json, tsconfig, NestJS/Prisma/BullMQ code',
    focus: `type safety (any, unsafe casts, non-null assertions, unchecked JSON), async/await mistakes (floating promises, missing await, unhandled rejections, sequential awaits that should be parallel or vice versa), NestJS DI and module wiring, Prisma query correctness (N+1, missing transactions, unindexed filters, migration safety), BullMQ job safety (retries, idempotency, stalled jobs), API/DTO contract changes and breaking changes to BFF/API gateway consumers, dependency bumps and lockfile drift, per-call SDK client creation (fd/socket exhaustion).`,
    brain: 'baseline-typescript-backends-coding, baseline-typescript-coding',
  },
  terraform: {
    title: 'Terraform Engineer',
    appliesTo: '*.tf, *.tfvars, *.hcl, terragrunt, modules, .terraform.lock.hcl',
    focus: `plan impact (anything that forces replacement or destroy: renamed resources without moved{} blocks, changed immutable attributes, for_each/count key changes), state safety (import/moved/removed blocks, state moves), module and provider version pinning, lockfile consistency, variable validation and sensible defaults, outputs that leak secrets (missing sensitive=true), drift between environments, lifecycle (prevent_destroy, ignore_changes overuse), resources that are a known no-op or silently ignored by the provider, naming/tagging conventions, changeset files if the repo requires them.`,
    brain: 'baseline-code-review-platform-infra',
  },
  aws: {
    title: 'AWS Specialist',
    appliesTo: 'AWS resources (Terraform aws_*, serverless.yml, CDK, IAM JSON), AWS SDK usage in code',
    focus: `IAM least privilege (wildcard actions/resources, missing conditions, overly broad trust policies, PassRole), S3 (public access, encryption, versioning, lifecycle), KMS usage, VPC/security groups (0.0.0.0/0 ingress, egress), Lambda (timeouts vs upstream timeouts, memory, concurrency, DLQ, layers), API Gateway v1/v2 differences, RDS/Aurora (backups, deletion protection, parameter changes that reboot), SQS/SNS/EventBridge (retries, DLQ, visibility timeout vs handler time), CloudWatch/Datadog log retention, service quotas, cost impact of the change, AWS SDK v3 client reuse.`,
    brain: 'search for the AWS services touched by the diff',
  },
  cloud: {
    title: 'Cloud Engineer',
    appliesTo: 'Kubernetes manifests, Helm charts, Kustomize, Argo CD, container images, networking, DNS, ingress, autoscaling',
    focus: `resource requests/limits, probes (readiness/liveness/startup correctness), HPA/KEDA settings, PodDisruptionBudgets, rollout strategy and zero-downtime deploys, image tags (no :latest, pinned digests where expected), ConfigMap/Secret handling, ingress/DNS/TLS changes, network policies, multi-AZ and failure domains, backwards compatibility during rolling deploys (old and new pods running together), stateful workloads, cluster-wide blast radius, cost and capacity.`,
    brain: 'search for the services/namespaces touched by the diff',
  },
  devops: {
    title: 'DevOps Engineer',
    appliesTo: '.gitlab-ci.yml, CI templates, Dockerfiles, scripts, Makefiles, release config, observability config',
    focus: `CI pipeline correctness (rules/only/except, needs/dependencies, merged-results pipeline behavior, caching keys, artifacts, job that silently passes on failure, allow_failure misuse), Dockerfile hygiene (pinned base images, multi-stage, non-root user, layer cache, no secrets in layers), shell script robustness (set -euo pipefail, quoting, idempotency, timeouts), release/rollback path, deploy ordering between services, monitoring/alerting/logging for the new behavior (Datadog monitors, log levels, tags), runbook impact, operability at 3am.`,
    brain: 'search for the pipeline/service touched by the diff',
  },
  security: {
    title: 'Security Engineer',
    appliesTo: 'every MR (always useful), especially auth, IAM, network, secrets, input handling, dependencies',
    focus: `committed secrets/keys/tokens (including in tests, fixtures, CI vars, tfvars), authn/authz gaps and IDOR, injection (SQL, command, template, path traversal, SSRF), unsafe deserialization, input validation, crypto misuse, PII/GDPR exposure (parker data: name, plate, contact, payment) in logs, analytics or third parties, overly broad IAM/RBAC/network exposure, dependency risks (new packages, typosquats, known CVEs), CI/CD supply chain (unpinned actions/images, token scopes), security headers/CORS.`,
    brain: 'search for security/compliance policy relevant to the diff, including policy-customer-parker-data-in-claude-ai-anlassbezogen if parker data is touched',
  },
  tester: {
    title: 'Tester / QA',
    appliesTo: 'any behavior change',
    focus: `changed behavior without a meaningful test, missing failure-path and boundary tests, weak or tautological assertions, tests that mock the thing under test, flaky patterns (timers, ordering, real network, shared state), test data that will rot, missing migration/rollback test, how a human would verify this on staging (concrete QA steps), regressions in adjacent flows. Judge coverage by reading the tests. Only when the run allows test execution: run the fast, scoped test command for the touched package and report the real result; never the whole monorepo suite.`,
    brain: 'baseline-code-review',
  },
  critical: {
    title: 'Critical Thinker',
    appliesTo: 'every MR (always useful): questions the premise and checks it against what PP Brain already knows',
    focus: `Challenge the change itself, not the code style. Is this the right problem and the right fix, or a symptom patch? Does the diff actually deliver what the MR description and linked ticket claim (scope creep, half-done, silently dropped requirements)? Hidden assumptions that make it work only in the happy case (traffic, ordering, environment, data shape, who calls it). Second-order effects: other teams, services, costs, on-call load, migration and rollback path, what breaks in six months. A simpler or existing alternative (an existing helper, module, platform feature, or a decision to not build this). Reversibility: one-way doors deserve more scrutiny. Then cross-check against PP Brain: does the change contradict an accepted ADR, decision, policy, standing convention, or a lesson from a past incident or post-mortem? Does it repeat an approach the Brain records as rejected or failed? Does it rely on a Brain entry that is superseded? Every Brain-based finding must name the entry (title or permalink) and quote the line it relies on; prefer current over superseded entries. If the Brain has nothing relevant, say so in looksGood instead of guessing. Severity: contradicting an accepted decision or repeating a known incident cause is at least major; a debatable design preference is minor at most.`,
    brain: `search broadly, several queries: the service/stack/module names touched, the problem the MR solves, the ticket ids, and "ADR"/"decision"/"incident"/"post-mortem" plus the topic. Follow up with mcp__pp-brain__get_knowledge on promising hits and mcp__pp-brain__get_related_knowledge to find linked or superseding entries (load both via ToolSearch "select:mcp__pp-brain__get_knowledge,mcp__pp-brain__get_related_knowledge"). Also read linked Linear tickets/ADRs mentioned in the MR description if reachable`,
  },
}
const ALL_KEYS = Object.keys(PROFILES)

const MAX_VERIFY_PER_PROFILE = 6
const MAX_VERIFY_TOTAL = 16 // bounds profiles:"all" to about 28 agents

// ---------------------------------------------------------------------------
// Shared rules
// ---------------------------------------------------------------------------
const PP_RULES = `Peter Park rules:
- Search PP Brain first: mcp__pp-brain__search_knowledge with BOTH query (3-8 terms) and prompt (full context). Name entries you relied on. Load it via ToolSearch "select:mcp__pp-brain__search_knowledge,mcp__pp-brain__get_knowledge".
- Before reporting, check the Brain entry "claude-gitlab-review-bot-recurring-false-positives-to-push-back-on" (permalink b3fe8e) and do not repeat those false positives.
- Use the glab CLI for GitLab (already authenticated), e.g. glab api projects/:encoded/merge_requests/:iid/changes. Read-only: never approve, merge, comment, or push.
- ${RUN_TESTS
  ? 'Test execution is ALLOWED for this run (runTests:true): you may run scoped tests, lint and type-check for the touched packages.'
  : 'Do NOT execute code from the MR: no tests, builds, package installs, npm/pnpm scripts, Makefile targets, terraform init/plan or repo scripts. That runs unreviewed code with your credentials. Read the code instead; static, read-only queries (git, glab, kubectl get) are fine.'}
- Never change an environment: no apply, delete, patch, scale or write against any cluster, cloud account or database.
- No em-dashes in any text. Plain words. Every finding needs a concrete failure scenario, not a style opinion. Prefer fewer, real findings over many speculative ones.`

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------
const SCOPE_SCHEMA = {
  type: 'object',
  properties: {
    projectPath: { type: 'string', description: 'e.g. peter-park/typescript-backends' },
    projectId: { type: 'integer' },
    iid: { type: 'integer' },
    webUrl: { type: 'string' },
    title: { type: 'string' },
    author: { type: 'string' },
    description: { type: 'string', description: 'MR description, trimmed to the essentials' },
    sourceBranch: { type: 'string' },
    targetBranch: { type: 'string' },
    baseSha: { type: 'string', description: 'diff_refs.base_sha' },
    startSha: { type: 'string', description: 'diff_refs.start_sha' },
    headSha: { type: 'string', description: 'diff_refs.head_sha' },
    checkoutPath: { type: 'string', description: 'Absolute path where the MR head is checked out (detached)' },
    createdCheckout: { type: 'boolean', description: 'true if this run created the checkout/worktree' },
    changedFiles: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          status: { type: 'string', enum: ['added', 'modified', 'deleted', 'renamed'] },
          additions: { type: 'integer' },
          deletions: { type: 'integer' },
        },
        required: ['path', 'status'],
      },
    },
    diffStat: { type: 'string', description: 'Short human summary of what the diff does' },
    linkedTickets: { type: 'array', items: { type: 'string' } },
    pipelineStatus: { type: 'string' },
    selectedProfiles: {
      type: 'array',
      items: { type: 'string', enum: ALL_KEYS },
      description: 'Profiles relevant to this diff',
    },
    selectionReason: { type: 'string' },
  },
  required: ['projectPath', 'iid', 'webUrl', 'title', 'baseSha', 'headSha', 'checkoutPath', 'changedFiles', 'selectedProfiles'],
}

const FINDINGS_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'Post-change path (old path for deleted files)' },
          line: { type: 'integer', description: 'Line in the new file (or old file if side=old)' },
          side: { type: 'string', enum: ['new', 'old'], description: 'new for added/context lines, old for removed lines' },
          severity: { type: 'string', enum: ['blocker', 'major', 'minor', 'nit'] },
          title: { type: 'string', description: 'The claim in under 80 chars' },
          failureScenario: { type: 'string', description: 'Concrete input/state -> wrong outcome' },
          suggestedFix: { type: 'string' },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        },
        required: ['file', 'severity', 'title', 'failureScenario', 'confidence'],
      },
    },
    testsRun: { type: 'string', description: 'Commands run and their real result, if any' },
    qaSteps: { type: 'array', items: { type: 'string' }, description: 'Manual verification steps (tester profile)' },
    looksGood: { type: 'array', items: { type: 'string' }, description: 'Things done well, max 3' },
    brainEntriesUsed: { type: 'array', items: { type: 'string' } },
  },
  required: ['findings'],
}

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    refuted: { type: 'boolean' },
    reason: { type: 'string' },
    adjustedSeverity: { type: 'string', enum: ['blocker', 'major', 'minor', 'nit'] },
  },
  required: ['refuted', 'reason'],
}

const REPORT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['approve', 'approve-with-comments', 'request-changes'] },
    headline: { type: 'string', description: 'One line: verdict + the one thing that matters most' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          profiles: { type: 'array', items: { type: 'string' } },
          file: { type: 'string' },
          line: { type: 'integer' },
          side: { type: 'string', enum: ['new', 'old'] },
          severity: { type: 'string', enum: ['blocker', 'major', 'minor', 'nit'] },
          title: { type: 'string' },
          comment: { type: 'string', description: 'Ready-to-post inline comment: problem, failure scenario, suggested fix. No em-dashes.' },
          verified: { type: 'boolean' },
        },
        required: ['id', 'profiles', 'file', 'severity', 'title', 'comment', 'verified'],
      },
    },
    mrWideNotes: { type: 'array', items: { type: 'string' }, description: 'Points that do not anchor to a line' },
    qaSteps: { type: 'array', items: { type: 'string' } },
    markdown: { type: 'string', description: 'Full review report in markdown, profile-by-profile summary table + ranked findings' },
  },
  required: ['verdict', 'headline', 'findings', 'markdown'],
}

// ---------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------
log(`review-mr ${MR || 'current branch'}${POST ? ' (stage drafts)' : ''}`)
phase('Scope')

const requested = input.profiles === 'all' ? ALL_KEYS : Array.isArray(input.profiles) ? input.profiles : null
if (requested) {
  const bad = requested.filter(k => !PROFILES[k])
  if (bad.length) throw new Error(`Unknown profiles: ${bad.join(', ')}. Valid: ${ALL_KEYS.join(', ')}`)
}

const profileMenu = ALL_KEYS.map(k => `- ${k}: ${PROFILES[k].appliesTo}`).join('\n')

const scope = await agent(
  `Prepare a GitLab merge request for a multi-profile code review. MR reference: ${MR || `none given: run "glab mr view --output json" in ${REPO || 'the current working directory'} to find the open MR for the checked-out branch. If there is none, stop and say so in diffStat with an empty changedFiles list.`}

${PP_RULES}

Steps:
1. Resolve the MR with glab (glab api "projects/<url-encoded path>/merge_requests/<iid>" and ".../changes" or ".../diffs"). Capture title, author, description, branches, diff_refs (base_sha, start_sha, head_sha), head pipeline status, linked Linear tickets (IN-xxxx etc. in title/description/branch).
2. Check out the MR head, detached, so reviewers can read full files and run scoped commands:
   ${REPO
     ? `- Local clone given: ${REPO}. cd there, git fetch origin "+refs/merge-requests/<iid>/head:refs/remotes/origin/mr-<iid>" and git worktree add --detach "${REPO.replace(/\/+$/, '')}/.claude/worktrees/review-mr-<iid>" <head_sha> (reuse it if it already exists and is at head_sha).`
     : `- No local clone given. If one exists next to the session cwd (look for a dir whose git remote matches the project), use it as above. Otherwise git clone --filter=blob:none the project into /tmp/review-mr/<project-name>-<iid> and check out head_sha detached.`}
   Report the absolute checkoutPath and whether you created it.
3. Select which reviewer profiles are relevant to THIS diff. Be selective: a pure Terraform MR does not need typescript; a TS-only change does not need terraform. Always include developer for application code, and security and critical for every MR. Profiles:
${profileMenu}
${requested ? `\nThe user REQUIRED these profiles; return exactly them as selectedProfiles: ${requested.join(', ')}` : ''}
Return the structured scope.`,
  { label: 'scope', phase: 'Scope', schema: SCOPE_SCHEMA, effort: 'low' }
)
if (!scope) throw new Error('Scope agent failed; nothing to review.')
if (!scope.changedFiles.length) return { mr: scope.webUrl || MR, verdict: 'unknown', headline: scope.diffStat || 'No MR or no changes found.' }

const selected = (requested || scope.selectedProfiles).filter(k => PROFILES[k])
log(`${scope.projectPath}!${scope.iid}: ${scope.changedFiles.length} files, profiles: ${selected.join(', ')}`)

const fileList = scope.changedFiles.map(f => `${f.status.padEnd(8)} ${f.path} (+${f.additions || 0}/-${f.deletions || 0})`).join('\n')
const mrContext = `MR: ${scope.webUrl}
Title: ${scope.title}
Author: ${scope.author || 'unknown'}
${scope.sourceBranch || '?'} -> ${scope.targetBranch || '?'}  base ${scope.baseSha}  head ${scope.headSha}
Pipeline: ${scope.pipelineStatus || 'unknown'}  Tickets: ${(scope.linkedTickets || []).join(', ') || 'none'}
What it does: ${scope.diffStat || ''}
Description:
${scope.description || '(empty)'}

MR head is checked out at: ${scope.checkoutPath}
Full diff: cd ${scope.checkoutPath} && git diff ${scope.baseSha} ${scope.headSha}
Changed files:
${fileList}`

// ---------------------------------------------------------------------------
// Review -> Verify, pipelined per profile
// ---------------------------------------------------------------------------
const reviewPrompt = k => {
  const p = PROFILES[k]
  return `You are the ${p.title} on a code review panel for this GitLab MR. Review ONLY through your lens; other experts cover the rest, so do not pad with findings outside your area.

${mrContext}

Your checklist:
${p.focus}

PP Brain: start with ${p.brain}. If the repo has CLAUDE.md, README or CONTRIBUTING rules, they bind this review.

${PP_RULES}

How to work:
- Read the full diff and, for each touched file, enough of the surrounding code at ${scope.checkoutPath} to judge it (callers, types, related config). Look for problems the diff CAUSES, not pre-existing ones, unless the diff makes them worse.
- Anchor every finding to a file and line from the diff: side=new for added/context lines, side=old for removed lines. MR-wide points go in a finding with the most relevant file and no line.
- Severity: blocker = will break prod, lose data, or open a security hole; major = real bug or risk that should be fixed before merge; minor = should fix, low risk; nit = optional.
- Zero findings is a valid, good answer when the diff is clean in your area.`
}

const verifyPrompt = (k, f) => `You are a skeptical senior reviewer. Another reviewer (${PROFILES[k].title}) claims this about MR ${scope.webUrl}:

[${f.severity}] ${f.title}
Location: ${f.file}${f.line ? ':' + f.line : ''} (${f.side || 'new'} side)
Failure scenario: ${f.failureScenario}

The MR head is checked out at ${scope.checkoutPath}; diff: git diff ${scope.baseSha} ${scope.headSha}.
Try to REFUTE the claim: read the actual code, callers, config, and framework/provider behavior. Is the failure scenario actually reachable? Is it already handled elsewhere? Is it pre-existing and not made worse? Is it a known false positive (Brain entry b3fe8e)?
If the claim rests on a PP Brain entry (ADR, decision, policy, incident), fetch that entry with mcp__pp-brain__get_knowledge and check mcp__pp-brain__get_related_knowledge for a superseding entry: refute if the entry does not say what is claimed, is superseded, or does not apply to this code.
Judge the CORE claim: a wrong side detail (line number, exact wording, a secondary consequence) does not refute a finding whose central failure is real; note the correction in reason instead.
Set refuted=true if the core claim is wrong, unreachable, or pre-existing. If it is real but over- or under-rated, keep refuted=false and give adjustedSeverity. Default to refuted=true if you cannot confirm it from the code.`

phase('Review')
let verifyBudgetUsed = 0
const perProfile = await pipeline(
  selected,
  k => agent(reviewPrompt(k), { label: `review:${k}`, phase: 'Review', schema: FINDINGS_SCHEMA }),
  async (res, k) => {
    if (!res) return null
    const findings = res.findings.map(f => ({ ...f, profile: k }))
    const toVerify = findings
      .filter(f => f.severity === 'blocker' || f.severity === 'major')
      .sort((a, b) => (a.severity === 'blocker' ? 0 : 1) - (b.severity === 'blocker' ? 0 : 1))
    // Budget is claimed synchronously, so concurrent pipeline stages cannot overshoot it.
    const take = Math.max(0, Math.min(MAX_VERIFY_PER_PROFILE, MAX_VERIFY_TOTAL - verifyBudgetUsed))
    const capped = toVerify.slice(0, take)
    verifyBudgetUsed += capped.length
    if (toVerify.length > capped.length) {
      log(`${k}: ${toVerify.length - capped.length} blocker/major findings left unverified (per-profile cap ${MAX_VERIFY_PER_PROFILE}, run cap ${MAX_VERIFY_TOTAL})`)
    }
    const verdicts = await parallel(
      capped.map(f => () =>
        agent(verifyPrompt(k, f), { label: `verify:${k}:${(f.file || '').split('/').pop()}`, phase: 'Verify', schema: VERDICT_SCHEMA })
      )
    )
    const checked = capped.map((f, i) => {
      const v = verdicts[i]
      if (!v) return { ...f, verified: false }
      if (v.refuted) return { ...f, refuted: true, refuteReason: v.reason }
      return { ...f, verified: true, severity: v.adjustedSeverity || f.severity }
    })
    const rest = findings.filter(f => !capped.includes(f)).map(f => ({ ...f, verified: false }))
    const kept = checked.filter(f => !f.refuted).concat(rest)
    const dropped = checked.filter(f => f.refuted)
    return { profile: k, raw: res, kept, dropped }
  }
)

const done = perProfile.filter(Boolean)
const failedProfiles = selected.filter(k => !done.find(d => d.profile === k))
if (failedProfiles.length) log(`profiles that failed to report: ${failedProfiles.join(', ')}`)

// ---------------------------------------------------------------------------
// Synthesize: code-level dedupe, then one agent writes the verdict
// ---------------------------------------------------------------------------
phase('Synthesize')
const SEV_RANK = { blocker: 0, major: 1, minor: 2, nit: 3 }
const merged = []
for (const f of done.flatMap(d => d.kept)) {
  const twin = merged.find(m => m.file === f.file && m.line && f.line && Math.abs(m.line - f.line) <= 3)
  if (twin) {
    twin.profiles.push(f.profile)
    twin.alsoSaid.push(`[${f.profile}/${f.severity}] ${f.title}: ${f.failureScenario}`)
    if (SEV_RANK[f.severity] < SEV_RANK[twin.severity]) twin.severity = f.severity
    twin.verified = twin.verified || f.verified
  } else {
    merged.push({ ...f, profiles: [f.profile], alsoSaid: [] })
  }
}
merged.sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity])
const droppedAll = done.flatMap(d => d.dropped)
log(`${merged.length} findings after dedupe, ${droppedAll.length} refuted by verifiers`)

const profileSummaries = done
  .map(d => `- ${PROFILES[d.profile].title}: ${d.kept.length} kept, ${d.dropped.length} refuted. Tests: ${d.raw.testsRun || 'n/a'}. Good: ${(d.raw.looksGood || []).join('; ') || 'n/a'}`)
  .join('\n')
const qaSteps = done.flatMap(d => d.raw.qaSteps || [])

const report = await agent(
  `Write the final review for ${scope.webUrl} ("${scope.title}") from a panel of expert reviewers. Do not re-review the code; synthesize and judge.

Panel:
${profileSummaries}
${failedProfiles.length ? `Profiles that failed to report (say so in the report): ${failedProfiles.join(', ')}` : ''}

Findings after cross-profile dedupe (verified=true means a skeptic tried and failed to refute it; blocker/major unverified only if capped or verifier died; minor/nit are unverified by design):
${JSON.stringify(merged, null, 1)}

Refuted findings (do NOT include; mention the count only):
${droppedAll.map(f => `- [${f.profile}] ${f.title}: ${f.refuteReason}`).join('\n') || 'none'}

QA steps proposed: ${JSON.stringify(qaSteps)}

Rules:
- verdict: request-changes if any verified blocker or major remains; approve-with-comments if only minor/nit; approve if nothing.
- Merge findings that are the same root cause even if on different lines. Give each an id F1, F2, ... in severity order.
- comment: ready to post as an inline GitLab comment by a human reviewer: what is wrong, the concrete failure scenario, a suggested fix (code snippet if short). Tag the profile(s) in brackets at the start, e.g. "[Security, AWS]". No em-dashes, plain words, short.
- markdown: start with the headline and verdict, then a table Profile | Findings | Notes, then ranked findings with file:line links (${scope.webUrl}/diffs), then MR-wide notes and QA steps. Include the MR URL.`,
  { label: 'synthesize', phase: 'Synthesize', schema: REPORT_SCHEMA }
)

// ---------------------------------------------------------------------------
// Stage (optional): GitLab DRAFT notes, never published
// ---------------------------------------------------------------------------
let staged = null
if (POST && report) {
  phase('Stage')
  const postable = report.findings.filter(f => f.severity !== 'nit')
  staged = await agent(
    `Stage review comments on ${scope.webUrl} as GitLab DRAFT notes (unpublished; the human publishes them). Use glab api, project id ${scope.projectId || scope.projectPath} (URL-encode the path if no id), MR iid ${scope.iid}.

For each finding below, POST projects/:id/merge_requests/${scope.iid}/draft_notes with a JSON body sent via: glab api -X POST <path> -H "Content-Type: application/json" --input <file.json> (build the file with jq -n --rawfile). Do NOT use -f "position[...]" fields: glab sends them as flat literal keys and GitLab silently drops the position, creating an unanchored note.
Body: {"note": <comment>, "position": {"position_type":"text", "base_sha":"${scope.baseSha}", "start_sha":"${scope.startSha || scope.baseSha}", "head_sha":"${scope.headSha}", "old_path":<file>, "new_path":<file>, "new_line":<line>}} (old_path differs only for renames; use "old_line" instead of "new_line" for side=old; for an unchanged context line send both old_line and new_line).
After each POST, check the response has a non-null position; if not, delete that draft and retry.
If GitLab rejects the position (line not in the diff), retry once anchored to the nearest changed line in the same hunk; if that fails, post it as a draft note without a position, prefixed with "file:line".
Finally add ONE draft note without position holding the summary: headline, verdict, profile table, MR-wide notes, QA steps.
NEVER call the bulk_publish endpoint, never approve, never create non-draft notes. Check existing draft notes by this user first (GET .../draft_notes). Skip a finding only if a draft with the same body exists AND its position.head_sha equals ${scope.headSha}. A matching draft anchored to an older head_sha no longer renders on the diff after a push: DELETE it (DELETE .../draft_notes/:id) and stage the finding again against the current head.

Findings:
${JSON.stringify(postable.map(f => ({ id: f.id, file: f.file, line: f.line, side: f.side || 'new', comment: f.comment })), null, 1)}

Summary markdown:
${report.markdown}

Return a short plain-text list: id -> staged inline / staged unanchored / failed (reason), plus the draft count.`,
    { label: 'stage-drafts', phase: 'Stage', effort: 'low' }
  )
}

return {
  mr: scope.webUrl,
  profiles: selected,
  failedProfiles,
  verdict: report ? report.verdict : 'unknown',
  headline: report ? report.headline : 'synthesis failed; see findings',
  findings: report ? report.findings : merged,
  mrWideNotes: report ? report.mrWideNotes : [],
  qaSteps: report ? report.qaSteps : qaSteps,
  refutedCount: droppedAll.length,
  markdown: report ? report.markdown : '',
  checkoutPath: scope.checkoutPath,
  createdCheckout: scope.createdCheckout === true,
  staged,
}
