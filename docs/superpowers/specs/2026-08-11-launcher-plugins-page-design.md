# Launcher Plugins Page Design

**Status:** Approved design for the Target 1 Local Staff Test launcher

## Goal

Move plugin inspection and remediation out of the crowded Realm Readiness stack into a dedicated, independently scrollable Plugins page while keeping account sign-in, local-world status, and the fail-closed Play gate continuously visible.

## Scope

This change adds two center-panel tabs: **Readiness** and **Plugins**. Readiness remains the default launch-focused summary. Plugins presents detailed prerequisite and managed-component information. The right-side Account and Local World rail never moves, disappears, or scrolls with either center page.

The launcher version advances from `0.0.30` to `0.0.31`. Mod Organizer 2 remains unsupported in Target 1. Direct and Vortex-deployed installations remain the only supported layouts.

## Navigation and Layout

- A keyboard-accessible tab list appears above the center content with `Readiness` first and `Plugins` second.
- Exactly one page is visible at a time. Switching tabs preserves the selected Skyrim installation, account session, completed scans, verification report, expanded plugin row, and any safe status message.
- The center page owns vertical scrolling. The window title controls, project branding, Account card, Local World card, and Play control remain visible.
- Readiness retains compact launch gates. Selecting a plugin-related readiness gate switches to Plugins and focuses the matching row instead of expanding a large remediation card in Readiness.
- The launcher opens on Readiness after startup. It never remembers the Plugins tab across process restarts.

## Plugins Page

The page groups entries into **Needs Attention**, **Required**, and **Optional**. Within each group, the existing dependency order is stable. Required entries include Skyrim runtime, SKSE, Address Library, SSE Engine Fixes, Skyrim Platform, Veloria SkyMP client, SkyMP settings, Open Cities order, and Veloria bridge files. Optional entries are shown only when the approved prerequisite registry defines them.

Each row contains:

- plugin/component display name;
- detected version when the native scan supplies one;
- one closed status: `Verified`, `Missing`, `Needs Review`, `Checking`, or `Locked`;
- a down-arrow button using `aria-expanded` and `aria-controls`;
- an expandable detail panel containing sanitized detection evidence, plain-language remediation, and the single allowed action for that component.

Only one row is expanded at a time. Raw filesystem paths, account IDs, tokens, hashes, database identifiers, and signing material are never rendered.

## Actions and Authority

- Third-party components remain read-only. Their actions are limited to opening a reviewed official download page or rescanning installed files.
- The launcher never downloads, patches, deletes, or overwrites Nexus, SKSE, Skyrim Platform, Open Cities, or other third-party files.
- Signed Veloria-owned packages may use the existing allow-listed install, verify, and atomic repair commands.
- `Veloria SkyMP client` and `SkyMP settings` use the existing signed-package installer when the signed local manifest authorizes those components.
- `Veloria bridge files` displays the authoritative managed-component verification result independently from overall game readiness. It may be `Verified` while Play remains locked by another prerequisite.
- Actions remain disabled while another operation is active. A failed action keeps the last completed scan visible and exposes only a stable sanitized message.

## Readiness and Play Safety

Moving details to Plugins does not weaken launch evaluation. Play remains enabled only when the existing profile, local stack, account, prerequisite, managed-file, and verification-freshness gates all pass. The Plugins page is a presentation and remediation surface, not a new authority source.

The Account/Login rail stays usable on both tabs. Signing in or out does not change the active tab. If account or server readiness expires, Play relocks immediately without discarding plugin scan results.

## Accessibility

- Tabs implement `role="tablist"`, `role="tab"`, `role="tabpanel"`, `aria-selected`, and keyboard Left/Right/Home/End navigation.
- Expanders are real buttons and remain operable by keyboard.
- Status is conveyed by text and icon, never color alone.
- The center scroll container supports 100% through 200% Windows scaling without hiding Account or Play.
- Focus moves to a matching plugin row only when navigation was initiated from a readiness gate; ordinary tab switching does not steal focus.

## Testing and Acceptance

TDD coverage must prove:

1. Readiness is the default and only one tab panel is visible.
2. Tab click and keyboard navigation switch panels with correct ARIA state.
3. Account, Local World, and Play remain present and unchanged on both tabs.
4. The plugin list is grouped and dependency-ordered, with one expandable row at a time.
5. A readiness gate can open and focus its matching plugin row.
6. Third-party rows expose only reviewed official-page/rescan actions; Veloria rows expose only signed install/verify/repair actions.
7. Valid Veloria files remain `Verified` when SkyMP or another prerequisite keeps Play locked.
8. Operation progress, terminal failure, rescan, and preserved-result behavior remain deterministic.
9. No raw path or secret-bearing value is rendered.
10. The complete launcher UI test suite, TypeScript build, Rust launcher tests, and installer audit pass before packaging `0.0.31`.

## Out of Scope

- Mod Organizer 2 virtual-filesystem support.
- A general mod manager, load-order editor, automatic Nexus downloader, or arbitrary patch engine.
- Remote VPS/staging endpoints or production signing keys.
- Changes to backend, SkyMP movement authority, account roles, or gameplay simulation.
