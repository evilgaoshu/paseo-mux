---
title: A Pi prompt counts as delivered only once Pi records the same user message
author: Daniel
date: 2026-11-29
branch: feat/pi-adapter-v0.2
cost: { minutes: 1, tokens: 20677 }
id: l-1c1d017a
scope: repo
status: active
src: agent
---

## Decided
`createPiInputCompanion` answers "accepted" only after Pi emits a user message whose text equals what was sent; otherwise "uncertain", and further prompts and config changes are held for up to a minute or until the agent settles. The socket is looked for in fixed /tmp first, then the temp dir, so the daemon and the pane need not share TMPDIR.

## Tried and ruled out
Trusting the send call or the idle flag: Pi still reports idle while input handlers and auth run after the send, and the public send swallows asynchronous errors, so a second prompt could slip in and a lost one would look sent.

## Watch out
Because idle stays true during that preflight, a prompt typed in the terminal in that window cannot be detected. Editing the extension means updating `COMPANION_SHA256`; the plugin refuses a companion whose bytes differ.

In the code: `createPiInputCompanion` in `plugin/harness-extension/pi.ts`, `submitPiInput` in `plugin/server/harness/pi/input.ts`, `plugin/server/harness/pi/companion-hash.ts` (Pi 1.7.0).
