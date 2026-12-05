# Repository Development Instructions

Maintain a consistent, professional, and readable engineering style suitable for academic review.

## Project Context

- This repository is Web Lab 6, inherited from Lab 5, with the WebRTC variant.
- Preserve the existing technology stack: Angular, AnalogJS, RxJS, and SSR on the frontend; Java 21, Spring Boot, SQLite, jOOQ, Flyway, and JWT on the backend; Docker Compose for infrastructure.
- Preserve working Lab 5 functionality while implementing requested changes.

## Language and Presentation

- Write all new source-code identifiers, file and directory names, code comments, JSDoc, JavaDoc, log messages, error messages, test descriptions, and technical documentation in English.
- Write Copilot instructions in English.
- Write Git commit messages, branch names, Git tags, pull request titles and descriptions, and issue descriptions in English.
- Use Conventional Commits for all commit messages, and accurately describe the implemented changes.
- Preserve the Russian-language assignment description and README content required by the course, as well as the existing application interface language.
- Do not unnecessarily translate existing Russian comments or modify unrelated files.
- Never introduce Vietnamese text into tracked repository files or Git history. Vietnamese may be used in conversational explanations and final reports to the project owner.
- Avoid redundant comments, excessive documentation, unnecessary abstractions, and artificial progress-tracking files.

## Development Workflow

- Inspect the repository, current branch, Git status, existing changes, and relevant code before making changes.
- Implement the requested scope directly, then run appropriate tests, linting, builds, and functional checks. Investigate failures, distinguish pre-existing issues from regressions, and revalidate fixes.
- Review the resulting diff for correctness, security, and scope before committing.
- Work only in the current workspace. Do not clone the repository, create another workspace or worktree, or switch branches unless explicitly requested.
- Follow Gitflow: `main` is for stable releases, `develop` for integration, and `feature/*`, `release/*`, and `hotfix/*` for their respective work. Do not develop features directly on `main` or `develop`.
- Do not stage unrelated existing changes. Inspect the staged diff before committing, and do not create empty commits or commit incomplete work with serious failures.
- Local commits are permitted when requested or established by the task workflow. Do not push, merge, rebase, force-push, amend, or rewrite Git history unless explicitly requested.
- Never discard or overwrite valid local changes. Do not modify unrelated files.

## Engineering Principles

- Keep the existing technology stack unless a change is requested.
- Apply separation of concerns, SOLID, and DRY pragmatically; prefer simple, consistent, maintainable solutions over unnecessary architecture.
- Do not rewrite the project to address a focused issue or add features outside the requested scope.
- Do not disable SSR, authentication, or authorization to work around an error.
- Do not substitute mocks for real production functionality or misrepresent test results.
- Follow existing code patterns and directly related documentation conventions.

## Security and Data Protection

- Never commit `.env` files, JWT secrets, access tokens, passwords, private keys, or local databases. Keep example environment files such as `.env.example` available in the repository.
- Do not hardcode credentials or expose secrets in terminal output or reports.
- Do not delete user data, databases, Docker volumes, or Git history.
- Do not change system-wide security settings or perform destructive actions without user approval.
- Use dedicated test data for validation and clean it up only within the task's scope.
