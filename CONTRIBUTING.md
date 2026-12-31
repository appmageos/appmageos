# Contributing to AppMageOS

Thank you for helping. This page says how to report problems, ask
questions and send changes.

## Report a bug or request a feature

Open a [GitHub issue](https://github.com/appmageos/appmageos/issues/new/choose)
and pick a form:

- **Bug report**: the version, the machine or VM, what happened, what you
  expected, steps to reproduce and logs. Remove personal data from logs first.
- **Feature request**: the problem you want solved and how you would like it
  to work.

Search the open issues and the
[known issues](https://os.appmage.online/docs/user/technical-preview/known-issues)
first.

Do not report security problems in public issues. Follow
[`SECURITY.md`](SECURITY.md).

## Ask a question

Use [GitHub Discussions](https://github.com/appmageos/appmageos/discussions)
for questions, ideas and help with installing or using AppMageOS.

## Build and test

Read [`README.md`](README.md) and
[Build AppMageOS from Source](project/docs/developer/building/build-from-source.md).
In short:

- On AppMageOS, work in the development container: `./scripts/dev-container.sh`
  (guide: `project/docs/developer/building/develop-on-appmageos.md`).
- Run `./scripts/bootstrap.sh` once (x86_64 Ubuntu 24.04+/Debian 13+,
  Fedora 41+ or Arch; about 60 GB free disk, 8 GB RAM). It installs the host
  tools (a container engine, `just`, QEMU/KVM, Node.js 22+, Bun, mkosi) and
  prepares `.runtime/`. Re-running it is safe.
- `just` drives everything. Run `just` to list the recipes.
- Build a development image with `just build-os dev` and boot it with
  `just instance create --name default --type vm && just instance start --name default`.
- Apply source changes to the running VM with `just sync` (or `just sync -a`
  for app code only). You do not need to rebuild the image for most changes.
- Before you open a pull request, run `just test-all`. It is what CI runs on
  every pull request: the documentation checks, the agent capability
  catalogue, the private-names check and every app's own test suite. It needs
  no VM or image. If you changed RPC decorators, app commands or `os-cfg`
  commands, run `just agent-catalogue` first and commit the result.
- Also run the tests for the area you changed. `just --list | grep test` shows
  the test recipes. Native code is built and tested in the Docker builder image.
- Start Bun's tests with `bun test --isolate`. Without it all files share one
  global object, and a `window` that one file puts in place breaks the next.
- Tests get a temporary home folder and never touch yours. Run `bun test` in the
  app's own folder, and see
  [Testing and Validation](project/docs/developer/testing/testing-and-validation.md)
  before you add another way to start tests.

[`AGENTS.md`](AGENTS.md) has the full rules for working in this repository.
They apply to people and AI tools alike.

## Pull requests

- Keep each pull request to one change, and explain why it is needed.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for
  commit messages, for example `fix(installer): keep the disk list after a rescan`
  or `docs(user): explain Boxes storage`.
- Keep the docs in step with the code. If a change alters how a part of the
  system works, update its architecture document under
  `project/docs/architecture/` (or the app's own `docs/`) in the same pull
  request.
- New user-facing text must be translatable.
- Do not add personal data: real names, addresses, phone numbers or
  credentials, in code, tests, docs or logs. Use fictional examples.
- Fill in the pull request template, including how you tested the change.

## How a pull request lands

AppMage develops AppMageOS in a private repository and publishes reviewed
source snapshots here. An accepted pull request is applied there with you
as its author, tested, and published with the next snapshot. The pull
request is then closed with a link to the published commit. Your name and
email stay on the commit.

## Contributor License Agreement

Before we can merge your first pull request, you must sign the
[Contributor License Agreement](CLA.md). A bot asks you to sign it on your
first pull request; you sign once by replying to it.

The agreement grants AppMage Private Limited a licence to your contribution,
including the right to relicense it under other terms, which may include
commercial terms. You keep the copyright in your work. If you cannot accept
this, please open an issue to discuss the change instead of sending code.

## Code of Conduct

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Licence

AppMageOS is licensed under the [GNU General Public License v3.0 only](LICENSE).
