# Efficiency

Minimize total work without losing authority, context, recovery or a useful
result. A cheaper wrong answer is not an improvement.

## Rules

- A follow-up sends only the new message to the existing conversation, never its
  history or a summary request. A rotated or new conversation gets the goal and
  the current instructions it needs.
- Reuse an instruction revision only while its full text is still in context.
  A matching revision is not permission.
- Search and read bounded ranges before whole files or long logs. Say when a
  search was partial. Give another agent its assignment and the scoped
  instructions, not old conversations.
- Never call a model again because a reply was lost; recover the saved turn or
  Task. A saved result needs no browser.
- Do small jobs directly and delegate independent, substantial ones. One
  submission and one event-driven wait per result; no polling.
- Do not raise effort or switch provider silently to hide a failure.
- Do not clear cookies, delete an unresolved record or stop a live browser to
  improve a measurement.
- No continuous capture, background model work or extra always-running browser,
  scheduler or history mirror without a demonstrated need.

## Measure

Compare matching assignments and separate these where they can be observed:

| Metric | Meaning |
| --- | --- |
| Provider, model, effort | The verified selection, not a default label |
| Submissions | Real sends, including unconfirmed ones |
| New and reused conversations | Session and verified remote identity |
| Input and output bytes | Text sent and returned, not billing |
| Tool traffic, setup | Repeated reads, logins and model or connector checks |
| Recovery | Archive read, renewed observation or a new submission |
| Browser, latency, resources | Process lifetime, wall time, CPU, memory and disk |
| Completion | Result delivered and intended effects verified |

State what is unavailable. Do not invent tokens, savings, reset times or quota.
Less local overhead does not by itself mean fewer billed tokens.

## Standing continuity and efficiency regression gate

When a change affects execution or context, compare with the last verified
baseline and cover the affected cases:

1. A new conversation or workspace gets the required instructions.
2. A follow-up repeats neither history nor instructions.
3. Changed instructions, model or scope need new proof.
4. A rotation or new task carries the context it needs.
5. A refusal before sending causes no hidden model call or resend.
6. A reply lost after acceptance is recovered from the receipt.
7. A saved result is returned without running again.
8. Independent work runs in parallel without releasing another's resources.
9. Finished work is retired without a retry loop or loss of protected work.

Use isolated fixtures for exact counts and real provider work for live
acceptance; do not send prompts just to fill a metric. The gate never permits
skipping context or ownership proof.
