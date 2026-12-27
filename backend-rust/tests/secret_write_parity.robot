*** Settings ***
Documentation     Compare encrypted creates and updates on cloned and shared Go-migrated PostgreSQL vaults.
Library           SecretWriteParity.py
Suite Setup       Start Secret Write Stack
Suite Teardown    Stop Secret Write Stack

*** Test Cases ***
Only current authorized sessions and keys may modify secrets
    Synthetic Credentials Require Current Write Authority

Creates and updates preserve Unicode and repeated values with fresh nonces and immutable prior revisions
    Create And Update Preserve Bytes And Revision Rules

Write-only keys cannot read and their project, environment and name limits remain enforced
    Write Only Key And Name Environment Scopes Are Enforced

Organization editors write as themselves and lose access on downgrade
    Organization Role Changes Bind The Actual Actor

An enrolled Unicode name exceeding the new key byte limit still accepts updates
    Legacy Names Remain Updatable Without Relaxing Creation

Malformed inputs, foreign and deleted secrets leave no changes behind
    Invalid Inputs And Missing Secrets Have No Durable Effect

Rejected audit, outbox or journal rows roll back the whole write and a later retry succeeds
    Audit Outbox And Journal Failures Roll Back Both Mutations And Recover

Concurrent same-revision writers produce exactly one commit on each implementation
    Simultaneous Updates Have One Commit And One Conflict

Credentials revoked while a mutation waits cannot commit
    Revocation During A Wait Blocks Both Mutations

The mutation role is isolated and losing a required grant blocks startup and readiness
    The Writer Requires Separate Narrow Privileges

Failed requests during a database outage do not reappear after recovery
    Database Loss Refuses Changes Until Restored

Go and Rust share one vault across creates, key rotation, updates and a mixed-writer race
    Each Server Decrypts The Others Writes Across Rotation
