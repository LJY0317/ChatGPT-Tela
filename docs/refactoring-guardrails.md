# Refactoring guardrails

Make the smallest change that fixes the proven problem. Delete superseded paths,
compatibility branches, redundant checks and their tests before adding anything.

## Choose the change

- Compare it with current main and recent fixes. Integrate only behavior that is
  necessary and missing, in the code that already owns it.
- Find the real callers before deleting or moving an interface. Do not bring back an
  old implementation, or add a shim, for a route nobody needs.
- Fix the general case. Do not special-case an incident, account, path or label.
- A new retry, fallback, store or poller needs a real unmet requirement.

## Authority and recovery

- Use the exact identity at each boundary: install, service, workspace, operation,
  provider, account, slot, session or Task. A name, PID or matching text proves nothing.
- Settle an uncertain accepted operation from its effects. A failed observation never
  justifies a second send, command or deletion.
- Keep Local and Remote authority separate, and official Desktop independent of Tela.
- Do not widen folders, scopes or consent to get past a failure.

## Learned from failures

- Find the first abnormal boundary before editing. Label a guess as a guess, and add the
  missing evidence in the same change.
- A provider page can work for a reason the code does not state. Before refusing an
  action that succeeds today, establish what it really does and keep a working path.
- Make fixtures reproduce the live page. One that models only the assumption passes while
  the real page fails. Open menus close by themselves, and Gemini hides the app
  (`aria-hidden`) while a dialog is open.
- A page left open can show a change that was never saved. Confirm on a freshly loaded
  page.
- Cleanup that reports nothing looks like cleanup that works. Compare attempts with
  verified results.
- A command that writes settings must write only what was asked.
- On Windows compare native real paths, because short 8.3 names differ.
- After installing a provider-page change, ask every affected provider first, including a
  connector whose name contains punctuation.

## Review

Test normal work and one conflicting or uncertain case, including downstream users of
shared logic and, where affected, active work, interruption and restart. Report affected
workflows, results, state or automatic work added and removed, and measurements that
changed. Use the [efficiency gate](token-efficiency.md#standing-continuity-and-efficiency-regression-gate)
for context and recovery changes. Source tests do not prove installed or provider
behavior. Do not reinstall or restart the product without authorization, and check that
the final diff stays within the request. See [development and release](agent-workflow.md).
