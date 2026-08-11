# Local World Staff Playtest

This procedure is for the unsigned, loopback-only Local Staff Test launcher. It does not authorize a staging or production deployment.

1. Install the current test launcher and open it normally. Opening the launcher never starts the world automatically.
2. Select **Start Local World**. Wait until MariaDB, Redis, Fastify Backend, Artifact Server, and SkyMP Server each show **Ready**. If the host is already running, the launcher adopts the matching protected instance instead of creating duplicates.
3. If one component reports **Needs Attention**, correct that dependency and select **Retry**. Healthy earlier components remain visible and are not falsely restarted.
4. Select Skyrim. The launcher performs the trusted prerequisite scan followed by automatic read-only verification of Veloria-owned files. Third-party files remain read-only.
5. Sign in as `StaffAlice` or `StaffBob`. Password provisioning remains the separate no-echo operator procedure. **Remember securely** stores only the rotating refresh credential; no password is saved or restored.
6. Confirm every gate is green, then select **PLAY LOCAL TEST** and complete the one-time game-link approval.
7. Close and reopen the launcher once. The world must remain running, the launcher must adopt it, and the remembered staff identity may restore only after Fastify is ready.
8. Select **Stop Local World**, accept the confirmation, and verify that game-facing services stop before MariaDB and Redis. Stop preserves MariaDB and Redis volumes and all local test progress.
9. Confirm **Play relocks** immediately after Stop, stale status, or an unexpected component exit.

## Recovery and rollback

- Retry only from the failed dependency boundary. Never delete local volumes as a routine repair.
- Sanitized logs may be attached to a staff issue, but exclude credentials, pairing codes, account identifiers, and private filesystem paths.
- Before changing builds, retain the current installer and evidence. If 0.0.33 fails its gates, uninstall it and reinstall the previous installer; do not reuse a newer runtime bundle with an older launcher.
- A rollback preserves MariaDB and Redis volumes. Destructive volume deletion requires a separate explicit operator decision.
