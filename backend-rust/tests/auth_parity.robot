*** Settings ***
Documentation     Direct Go/Rust comparison for authenticated reads in a loopback-only network namespace.
Library           AuthParity.py
Suite Setup       Start Parity Stack
Suite Teardown    Stop Parity Stack

*** Test Cases ***
Project lists enforce ownership, current membership and tombstones
    Projects Follow Owner Membership And Deletion

Removing membership hides an assigned project on the next request
    Removed Member Immediately Loses Assigned Project

Session lists are isolated by user and identify the calling session
    Session Lists Are Isolated And Identify Current Login

Missing headers, bad bearers and API keys match Go decisions
    Missing And Invalid Credentials Match

Logout takes effect after both servers have accepted the same token
    Logout Revokes An Already Used Session

Revoking another session preserves the caller and other accounts and records one change
    Revoke Only The Selected Other Session

Expired or unbound tracked sessions are denied
    Expired Or Unbound Sessions Are Denied

A matching stored hash still requires a valid signature
    Stored Token Hash Does Not Replace Signature Verification

An active agent is forbidden and its revoked lease invalidates the credential
    Leased Agent Tokens Cannot List Human Metadata

Database loss fails closed after an accepted read and recovery restores it
    Database Loss Refuses Previously Accepted Human

Rust uses a read role restricted to the metadata projection
    Read Role Excludes Private Columns And Writes
