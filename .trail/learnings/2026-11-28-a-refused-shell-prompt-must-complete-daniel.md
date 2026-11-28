---
title: "A refused shell prompt must complete its turn, and an imported chat can only be titled by a user message"
author: Daniel
date: 2026-11-28
branch: fix/issue-13-trial-polish
cost: { minutes: 30, tokens: 116010 }
id: l-82626360
scope: repo
status: active
src: agent
touches:
  - plugin/server/session.ts
  - plugin/server/prompt.ts
---

## Decided
- Text a shell can never take (more than one line, control characters, too long) ends as a completed, empty turn with an error row. Why: Paseo marks the chat errored for any failed prompt result, with no way to opt out. Cost: command-line send now reports success for these refusals.
- Imported chats with no user message get one plugin-added message whose first line is the title. Why: Paseo derives an imported chat's title only from the first user message; the session title, the opened title and the plugin API cannot set it.

## Tried and ruled out
- Renaming the agent through the plugin's Paseo API: it has no agent rename, and the agent-created hook does not fire for imports.
- Looking for the "configuration error" text in Paseo core or this plugin: it is written by the third-party Herald plugin, which has a model summarise every failed turn.

## Watch out
- Refusals about shell input being off or the chat being read-only stay failed on purpose.

In the code:
- plugin/server/session.ts: refusePrompt, importTitleRow; plugin/server/prompt.ts: admit
- Paseo: packages/server/src/server/agent/agent-manager.ts resolveImportedAgentTitle, finalizeForegroundTurn; plugin-provider.ts startTurn
