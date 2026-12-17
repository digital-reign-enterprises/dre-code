# Contributing to DRE Code

Thank you for contributing to **DRE Code**!

## Development Setup

1. Install **Node.js 22+** and **Git**.
2. Clone the repository and install dependencies:
   ```bash
   npm install
   npm run icons
   npm run dev
   ```

## Before Submitting a Pull Request

Please verify all checks pass locally:

```bash
npm run typecheck
npm test
npm run test:e2e
npm run test:engine
```

## Guidelines

- **Keep `src/shared/` pure**: No Node.js, Electron, or DOM imports in `src/shared/`.
- **Preserve IPC & Path Jailing**: Any new IPC channel must be declared in `src/shared/ipc.ts`, validated in `src/main/ipc.ts`, and scoped to a `sessionId` rather than accepting arbitrary filesystem paths from the renderer.
- **Keep Provider Parity**: New agent features should work across cloud providers (Anthropic, OpenAI, Gemini, OpenRouter) and local OpenAI-compatible servers (Ollama, LM Studio).

By contributing, you agree that your contributions will be licensed under the [MIT License](./LICENSE).
