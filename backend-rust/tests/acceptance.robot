*** Settings ***
Documentation     Rust public API contracts on an isolated PostgreSQL cluster with column-level read grants.
Library           Acceptance.py
Suite Setup       Create Private Database
Suite Teardown    Remove Private Database
Test Setup        Start Public API
Test Teardown     Stop Public API

*** Test Cases ***
Liveness and readiness identify the running service
    Liveness And Readiness Match Contract

The public OpenAPI document stays byte-compatible
    Docs Match Canonical Bytes

An enabled widget exposes only its permitted origin fields
    Enabled Projects Expose Only Public Origin Fields

Only explicitly configured browser origins receive access headers
    Browser Origins Receive Only Configured Access

Registered GET routes preserve existing trailing-slash redirects
    Canonical Get URLs Preserve Queries

Disabled, missing and deleted projects return identical errors
    Hidden Projects Have Identical Responses

Malformed inputs count toward the per-peer embed limit
    Malformed Requests Consume The Peer Burst

The public service offers no private management surface
    Private Routes And Writes Are Unavailable

Database loss denies reads and readiness while liveness continues
    Database Outage Preserves Liveness And Generic Responses
