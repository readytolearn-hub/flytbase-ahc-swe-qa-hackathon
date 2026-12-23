
Slice 1 bug flag: BUG_DUPLICATE_JOIN=true skips the sessionId duplicate check in store.ts. scripts/bug-duplicate-join.ps1 sends 2 parallel joins with the same sessionId. OFF (off3): 1 join line. ON (on3): 2 join lines. Browser double-click is blocked by the disabled button, so the bug is shown server-side.
