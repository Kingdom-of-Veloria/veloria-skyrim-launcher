# SkyMP Bridge Operator Recovery

Production repair uses a **two-person** procedure. One operator prepares the exact target, reason, and correlation ID; a separate approver verifies the target against the incident record before the capability is used. The same correlation ID must be retained in the immutable attempt and outcome audit rows.

The operator capability is separate from SkyMP server credentials. Requests travel only through the private HTTPS operations route. Never paste a capability, key, ticket, event payload, or player identifier into the incident record or logs.

The approver must confirm the latest durable cursor and quarantine state before a release, key-metadata rotation, server disablement, or forced channel disconnect. Afterward, both operators verify the audited outcome and that replay resumes from the durable MySQL cursor. A failed outcome is investigated; it is never bypassed by editing Redis or client state.
