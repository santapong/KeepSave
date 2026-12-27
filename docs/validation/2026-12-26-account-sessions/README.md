# Account session recovery · 26 December 2026

KeepSave task #222 builds on `feat/rust-backend` at `d15bbf6`. This local UI and test change uses the existing Go revocation endpoint and account-session read contract.

## Product decision

An account holder needs to end one remote login, keep the current login working and know what happened after a connection loss. The old screen placed every session below the optional account controls and labeled each remote login “Another session”. A confirmed DELETE followed by an unavailable list showed the same retry message as a failed DELETE.

We reproduced that sequence on the original build. The browser showed a revoke failure, even though Go returned 204 and both servers returned 401 on the selected login's next protected request. Reloading the page could recover the list but lost the recent action's context. Changing the text alone would leave the stale action available. We chose a client-side confirmation and refresh using the existing read API. A bulk sign-out would affect unrelated logins and require a different user decision.

The screen now groups the current login, other active logins and past sessions. The displayed browser and platform are hints from the user agent. The current flag comes from the authenticated server response. The list reports the 100-record limit when reached.

| Condition | Expected outcome |
| --- | --- |
| Cancel the selected remote session dialog | Focus returns to the original control and no DELETE is sent. |
| The server confirms a revoke and the subsequent GET fails | Keep the selected row revoked, mark the list as potentially stale and allow a read-only refresh. |
| The DELETE reply is lost | Preserve uncertainty and block a repeat until a fresh list resolves the state. |
| A fresh list contradicts the confirmation | Display the conflict and require another check before a remote revoke. |
| A sign-in method is removed | Reload sessions and sign-in connections. A separate methods read failure preserves the removal result. |
| Another account owns the target | Reject the change and preserve both accounts and the audit trail. |

## Engineering evidence

- `npm run build`, `npm run lint` and the full frontend Vitest run with one worker passed. The production build emitted the same large-bundle warning as the baseline. The session tests cover cancellation, stale reads, ambiguous outcomes, sign-out, account method refresh and the history cap.
- The [Robot scenario](../../../backend-rust/tests/auth_parity.robot) uses disposable PostgreSQL 16.16 and synthetic users. Go handles the DELETE. Rust and Go both read the result. The test checks the caller, selected login and unrelated account before and after revocation, then repeats the DELETE and verifies exactly one matching audit event and outbox job. Both timezone runs passed.
- A visible isolated browser exercised the built account route on desktop and mobile using an ephemeral test proxy. It sent project/session GETs to Rust and management calls to Go. The test injected a failed follow-up GET and, separately, a lost DELETE reply. Recovery used one remote DELETE per journey. A separate check confirmed current-browser sign-out after a failed refresh. The normal development proxy still sends authenticated requests to Go.
- Method removal used frontend fixtures. The test did not use a live external identity provider. The Go backend tree matched the retained reference build's source. The Rust binary matched the December 3 receipt. No database schema, API permissions or production routing change is required.

## Acceptance and reversal

The automated checks establish the displayed outcome and service behavior. Whether users choose the correct login faster remains open. At the next design-partner walkthrough, use matched synthetic accounts, vary the screen order, and record correct target selection, duplicate submissions and whether the participant can distinguish confirmed from uncertain outcomes. Revisit the design if anyone ends the current login by mistake or believes an unconfirmed request succeeded.

The project owner decides integration. Reverting this UI change restores the previous account presentation. A completed server revocation remains effective and the affected client must sign in again.
