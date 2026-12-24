# Contributing

Thanks for your interest. The repo is early (see the README's Status), so
open an issue to discuss a change before sending a large pull request.

## Keep it synthetic

Cards, fixtures, logs and screenshots in issues and pull requests must be
made up. Never post real phone numbers, email handles, chat ids, message
text or `chat.db` contents. Redact before you paste.

## The card format is a contract

Cards stay in people's Messages history, so every version of the app must
keep drawing every card ever sent. Prefer additive changes (a new optional
field or component). The frozen wire fixtures must never be edited; a change
that breaks them is a breaking schema change and needs a new schema version.

## Checks

Install once with `npm ci`, then run every check with `bash scripts/check.sh`
(Python 3 and Node 24.16+). CI runs the same script on the maintainer's Mac
(`scripts/ci-local.sh --post`) and reports it on pull requests as `ci/local`.

What a card looks like and whether a tap comes back can only be checked on a
real iPhone: [`phone-test/`](phone-test/README.md) does that with a person
holding it. Say in the pull request if a change needs it.
