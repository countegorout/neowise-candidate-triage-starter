# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A take-home test assignment (Neowise, ~45–60 min, README is in Russian). A manager pastes an incoming customer request; the app classifies its topic and produces a draft reply via an AI model; the manager reviews it and decides what to send. The starter code is deliberately incomplete — the task is to harden `POST /api/triage`, improve the UI, and add a test. `README.md` is the source of truth for requirements.

## Commands

Node.js 20+, no dependencies, no `package.json`, no API keys.

```sh
node server.mjs            # serves http://127.0.0.1:3000 (override with PORT=...)
node --test                # built-in test runner (no tests exist yet — adding one is part of the task)
node --test path/to/file.test.mjs   # run a single test file
```

Manual check:

```sh
curl -s -X POST localhost:3000/api/triage -H 'Content-Type: application/json' -d '{"text":"Сколько стоит доставка? [timeout]"}'
```

## Architecture

Three files, plain ESM (`.mjs`), Node built-ins only:

- `server.mjs` — `node:http` server. `GET /` serves `index.html` (read once at startup); `POST /api/triage` calls `classify()` and returns its parsed output; everything else is 404. Note it calls `.listen()` at module top level, so to test the handler in-process it must be refactored (e.g. export the request handler / a `createApp()` and only listen when run directly) — or tests spawn the server as a child process on a free port.
- `mock-ai.mjs` — stand-in for the LLM. `classify(text, { signal })` returns a **string** (model output that must be parsed and validated, not trusted). It already supports an `AbortSignal`, which is the intended hook for the 300 ms timeout. **Do not change its behavior** (README requirement).
- `index.html` — single page with inline `<script type="module">`; currently dumps raw JSON into `<pre id="result">`.

### Mock failure triggers

Substrings in the request text (case-insensitive) select scenarios: `[timeout]` (1200 ms delay, abortable), `[error]` (throws), `[bad-json]` (non-JSON string), `[bad-topic]` (topic `refund`), `[empty-draft]` (whitespace draft). Otherwise topic is `delivery` if text contains "достав", `pricing` if "цен"/"стоим" (pricing wins if both), else `other`.

## Required API contract (from README)

- Input: JSON body with `text` as a non-empty string. Missing/empty/non-string `text` or malformed JSON → HTTP 400 `{"status":"invalid_input"}`.
- Valid model output → HTTP 200 `{"status":"ready","topic":"…","draft":"…"}`; topic ∈ `delivery | pricing | other`; draft must be a non-empty string (whitespace-only counts as empty).
- Model timeout (>300 ms), thrown error, unparseable or invalid output → HTTP 200 `{"status":"manual_review","topic":null,"draft":null}`.
- UI: show topic and draft on success; on `manual_review` show a clear message to the manager and clear any previous draft.
- At least one runnable test for the failure path, plus instructions for running it.

## Submission notes

Deliverable is a PR from a separate branch, with the untouched starter code as the first commit. The PR description must cover: run/test instructions, where AI output is validated, what happens on failure, which AI was used and what was verified by hand, and one sentence on the value to the manager and how to measure it. Unfinished parts should be marked in the PR.
