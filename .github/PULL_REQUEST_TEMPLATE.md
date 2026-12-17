## Summary
Describe what this pull request changes and why.

## Checklist
- [ ] `npm run typecheck` passes with 0 errors
- [ ] `npm test` passes
- [ ] `npm run test:e2e` passes (or explain if UI/E2E was not affected)
- [ ] `src/shared/` remains pure (no Node, Electron, or DOM imports)
- [ ] Any new IPC channels preserve `isTrustedSender` and `sessionId`-scoped path jailing
