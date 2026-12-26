*** Settings ***
Documentation     Compare current secret listing, individual values and durable effects on Go-seeded clones.
Library           SecretReadParity.py
Suite Setup       Start Secret Read Stack
Suite Teardown    Stop Secret Read Stack

*** Test Cases ***
An active agent reads only its leased key and loses access when the lease is revoked
    Leased Agent Reads Only Its Current Environment And Key

Current reads use Go's rotated key, preserve Unicode and exclude deleted entries
    Both Reads Return Current Values After Rotation Including Unicode

Empty and invalid UTF-8 imports match Go on both reads
    Empty Imported Values Omit The Value Field

The Go JSON size ceiling rejects an oversized list and rolls back its audit effects
    List Size Is Bounded By Go JSON Encoding

Reference resolution stays within readable rows and preserves Go's committed read events
    Only Readable References Expand And Failed Resolution Keeps Raw Read Events

Project, environment and name scope apply to both list and individual reads
    Project Environment And Key Scopes Filter Before Decryption

Environment query and body precedence still checks the real secret
    Environment Hints Do Not Replace Database Authority

Invalid sessions, unowned projects and missing records retain the expected error envelope
    Invalid Credentials And Resource Errors Do Not Change The Chain

Organization viewers cannot read values while editors, promoters and admins can
    Organization Members Need Editor Or Stronger Access

Scoped readers skip damaged values and an authorized decryption failure returns no partial list
    Scoped Reads Skip Damaged Rows And Authorized Failures Roll Back

Audit and job failures roll back the entire read and a later retry succeeds
    Injected Event Failures Abort The Read And Recover

Reads queued before session revocation or role downgrade recheck access under lock
    Queued Reads Recheck Revoked Sessions And Downgraded Roles

Reads queued before key deletion or scope narrowing recheck the current grant
    Queued Reads Recheck Removed And Narrowed API Keys

Missing, linked, public, short or mismatched master key files cannot start the Rust listener
    Secret Reads Require A Private Matching Master Key

Invalid profiles cannot start and value reads add no history value or write operations
    Secret Reader Exposes No Additional Operations

Vault and metadata roles stay separate and incorrect effective grants fail startup and readiness
    Reader And Vault Permissions Are Separate And Fail Closed

A database outage blocks both reads until recovery without cached disclosure
    Database Loss Does Not Serve Cached Plaintext

Expiry during the first audit append prevents later rows from being read
    Collection Rechecks Key Expiry Between Rows

Concurrent Go and Rust lists share one database without losing read events
    Concurrent Go And Rust Reads Share One Audit Head
