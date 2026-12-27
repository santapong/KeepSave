*** Settings ***
Documentation     Compare batch and historical reads, authorization, and committed receipts on Go-seeded clones.
Library           BatchHistoryParity.py
Suite Setup       Start Batch History Stack
Suite Teardown    Stop Secret Read Stack

*** Test Cases ***
Leased agents can batch only their own keys and cannot read historical values
    Agents Can Batch Only Leased Rows And Cannot Read History

Canonical redirects keep the query and the batch POST preserves the existing GET by ID
    Canonical Redirects And The Existing Get By ID Are Preserved

Batch results and missing names follow first occurrence order without duplicate receipts
    Batches Deduplicate In Request Order And Report Missing Keys

A full batch of one hundred distinct secrets preserves request and audit order
    One Hundred Unique Secrets Keep Order And One Read Receipt Each

Batch key count, byte length, invalid names and malformed bodies retain Go's errors
    Batches Enforce Key Count Name And Body Limits

Duplicate batch fields and null elements follow Go decoding and scope checks
    Duplicate Batch Fields Preserve Go Decoding

Unicode case folding of the keys field preserves the selected key and authorization
    Go JSON Simple Fold Preserves The Selected Key

The four MiB limit includes escaped values and the full missing names envelope
    The Serialized Batch Limit Includes Missing Names

API key scopes govern each batch member and historical secret
    API Keys Mask Unreadable Batch Names And Hide Unreadable History

Stale credentials, key precedence, project boundaries and missing authentication match Go
    Both Routes Preserve Credential Precedence And Reject Stale Authority

Historical values use retained encryption keys and the requested revision across rotation
    Historical Values Use The Requested Revision And Its Retained Key

Deleted secrets, foreign entries and invalid version numbers preserve Go's errors
    Tombstones Unknown IDs And Invalid Versions Keep Distinct Errors

An organization viewer cannot use either read while stronger active roles can
    Current Organization Roles Control Both Reads

Decryption, audit and outbox failures return no partial response or effects
    Decryption And Event Failures Cannot Release Partial Values

Session and API key removal during real lock waits block both reads
    Revocation While Queued Removes Authority On Both Routes

A batch rechecks key narrowing and expiry while waiting on authority or audit locks
    Batch Authority Changes Filter Names And Limit Audit Effects

A restricted function controls historical access and restores readiness after grant recovery
    Historical Access Is Narrow And Missing Grants Fail Closed

Batch uses the current API key grant after its permitted key names change
    Queued Batch Uses The Current Key Names

Database outage denies both reads until PostgreSQL recovers
    Neither Read Serves Values During Database Loss
