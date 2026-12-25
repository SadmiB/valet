// Runs before every tool call of a review session that valet started, as a Claude Code hook, also
// for the agents of its workflows. Approving and merging are for a person, with the buttons in valet
// or on GitLab. Exit code 2 blocks the call and tells Claude why.
let raw = ''
for await (const chunk of process.stdin) raw += chunk

const REASON =
  'Blocked by valet: a review session never approves or merges. Only the user does that, with the Approve button in valet or on GitLab. Do not try another way. Give your verdict and say that it is ready for them to approve.'

/** Whether this call would approve or merge a merge request. */
export function forbidden(tool, input) {
  if (/^mcp__/.test(tool)) return /approve|accept|merge/i.test(tool.split('__').pop()) && !/^(get|list|search|read|find|view)/i.test(tool.split('__').pop())
  const text = [input?.command, input?.content, input?.new_string, input?.code].filter((x) => typeof x === 'string').join('\n')
  if (/\bglab\s+mr\s+(?:[^\n;|&]*\s)?(approve|merge|accept)\b/i.test(text)) return true
  if (/mergeRequest(Approve|Accept)\b|reviewer_state=["']?approved/i.test(text)) return true
  // The API paths ".../merge_requests/12/approve" and "/api/reviews/approve", and the quick actions "/approve" and "/merge" in a comment.
  return /\b(glab|curl|wget|gitlab|fetch|http|https|requests)\b/i.test(text) && /\/(approve|merge)(?![\w./-])/i.test(text)
}

try {
  const call = JSON.parse(raw)
  if (forbidden(String(call.tool_name ?? ''), call.tool_input)) {
    console.error(REASON)
    process.exit(2)
  }
} catch {
  // Not readable: then it cannot be judged, so it does not run.
  console.error('Blocked by valet: the review guard could not read this call.')
  process.exit(2)
}
