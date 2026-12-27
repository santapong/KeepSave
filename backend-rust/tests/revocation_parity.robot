*** Settings ***
Documentation     Compare first writes from Go and Rust on two database copies with identical Go-issued sessions.
Library           RevocationParity.py
Suite Setup       Start Revocation Stack
Suite Teardown    Stop Revocation Stack

*** Test Cases ***
Missing, unsafe, short and mismatched audit keys prevent writer startup
    Wrong Audit Key Cannot Enable The Writer

The writer refuses a different database or excessive or missing privileges
    Writer Startup Requires The Right Database And Privileges

Damage to a historical audit row blocks startup until restoration
    Earlier Audit Damage Is Detected And Restoration Recovers

The writer cannot edit base records or reactivate a revoked login
    Reader And Writer Have Separate Limited Grants

Invalid credentials and unowned targets preserve all sessions and events
    Session Mutations Require Current Ownership

Revoking an owned remote login commits once and survives retry
    Selected Revocation Commits Once And Survives Retry

Logout and self-delete invalidate the caller without ending sibling sessions
    Logout And Self Delete Deny Later Use

Failed audit and outbox writes roll back and recover cleanly
    Required Event Failure Rolls Back The Session And Head

Concurrent duplicate requests across Go and Rust write a single event
    Concurrent Duplicates Preserve One Commit Across Writers

Two distinct users can revoke through different writers on the same chain
    Distinct Actors Share One Chain Across Go And Rust

A revoke already waiting behind logout must lose authority
    Waiting Revoke Rechecks Caller After Logout

Database outage refuses both actions and preserves the original sessions
    Outage Prevents Revocation Without Losing The Session

Revoking a session ends both metadata reads with all Rust switches enabled
    Combined Profile Denies Revoked Metadata Reads
