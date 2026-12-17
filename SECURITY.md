# Security Policy

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (such as renderer sandbox escapes, path-traversal bypasses in `FileService` / `GitService`, command-rule prefix bypasses in `PermissionRuleEngine`, or authentication bypasses in `McpWorkspaceServer`).

Instead, please report vulnerabilities privately through GitHub's **Report a vulnerability** (Security Advisories) tab on this repository, or email `security@digitalreignenterprises.com`, including:
- Affected version and OS
- Minimal reproduction steps or proof-of-concept
- Expected vs. actual security boundary behavior

We aim to acknowledge reports within 48 hours and coordinate a fix and advisory release.
