*** Settings ***
Documentation     A real Python workload, Go management operations and Rust vault operations on one isolated PostgreSQL database.
Library           WorkloadSafety.py
Suite Setup       Start Workload Stack
Suite Teardown    Stop Parity Stack
Test Setup        Create Workload Project

*** Test Cases ***
Preview shows the same permitted names as the issued Alpha grant
    Compare Reviewed And Issued Access

Python rejects stale changes and a deliberate guarded edit updates both APIs
    Compare Conditional Writes

Only a current read key can report an outcome and revoked keys leave no live report
    Verify Health And Offboarding

The active key count follows Go and Rust through restore and rotation
    Verify Key Usage And Rotation

An older dashboard confirmation cannot delete a newer revision
    Refuse A Stale Delete

Application favorites survive edits and stay private to their owner
    Verify Application Directory
