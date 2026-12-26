*** Settings ***
Documentation     Compare authenticated project detail and version metadata on one disposable Go vault.
Library           MetadataParity.py
Suite Setup       Start Metadata Stack
Suite Teardown    Stop Parity Stack

*** Test Cases ***
An owner and an organization viewer see only permitted metadata
    Owner And Viewer See Only Project And Revision Metadata

Project detail preserves customized embed settings and Go UUID spellings
    Project Details Preserve Embed Settings And UUIDs

Every supported role needs an active membership record
    Project Reads Require Active Authority At Every Role

Missing, foreign, deleted and malformed identifiers retain the Go errors
    Missing Foreign Deleted And Malformed Resources Match

Missing, expired, revoked and agent credentials are rejected on both routes
    Missing Expired Revoked And Agent Credentials Match

Only history accepts API keys and gives them precedence over bearer tokens
    Key Precedence And Lifetime Match Each Route

API keys require the correct project, action, environment and secret name
    Key Scope Checks Project Action Environment And Actual Secret

The first environment query overrides the GET body for scoped keys
    Query Environment Precedes The JSON Body

Humans retain tombstone history while API keys require a live secret
    Deleted History And Nullable Actor Stay Metadata Only

A history of 101 revisions returns the newest 100 in descending order
    History Stops At The Latest Hundred Revisions

Ownership alone does not grant access after organization membership ends
    Assigned Owner Also Requires Active Membership

Both waiting readers lose access when membership is revoked before their locks clear
    Waiting Reads Lose Access When Membership Is Revoked

Queued detail and history reads recheck revoked sessions and keys
    Waiting Reads Recheck The Presented Session And API Key

Queued history checks the latest secret name and environment grants
    Waiting History Rechecks Narrowed Key Scope

The Rust reader lacks raw key, ciphertext, nonce and write privileges
    Metadata Reader Excludes Values Credentials And Writes

Dropping a required grant blocks readiness and new listeners until restored
    Missing Metadata Privileges Block Readiness And Startup

Inherited access to private material or writes blocks readiness and startup
    Excess Metadata Privileges Block Readiness And Startup

Project detail and revision history leave audit and outbox state unchanged
    Metadata Reads Are Free Of Audit And Outbox Writes

Both services deny reads during a database outage and recover without cached access
    Unavailable Database Denies Reads And Recovery Restores Them
