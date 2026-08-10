# Kingdoms of Veloria Playable SkyMP Plugin Design

**Status:** Approved design

**Date:** 2026-08-09

**Target:** Staff-only closed alpha
**Game:** Steam Skyrim Special Edition / Anniversary Edition 1.6.1170

## 1. Purpose

The playable SkyMP plugin connects the verified Kingdoms of Veloria authority backend to a real Skyrim multiplayer runtime. It turns the existing reference adapter and closed-alpha vertical slice into a staff-testable game integration without weakening the bridge's zero-trust, idempotency, transactional-outbox, replay, snapshot, or authority boundaries.

The first milestone is intentionally narrow. It proves admission, confirmed gold and inventory state, item drops and claims, ordered event delivery, recovery, and one controlled immersive NPC in a real two-player Skyrim session. It is not a public beta, a full MMO interface, or a general AI-controlled world.

## 2. Selected approach

### 2.1 Decision

Use a trusted SkyMP server-side TypeScript package with the smallest required SkyrimPlatform client script.

The server package owns admission, trusted SkyMP context, server-generated action identifiers, backend authentication, event verification, reconciliation, and application of confirmed state. The client script captures approved input and renders confirmed results. It contains no service credential and has no independent durable authority.

### 2.2 Alternatives considered

1. **Native C++ / SKSE plugin.** This offers deeper engine control but materially delays the first playable test and adds memory-safety, ABI, and version-maintenance risk.
2. **Full hybrid TypeScript and C++ integration.** This may be appropriate later for performance-sensitive or unavailable engine hooks, but it is unnecessary before the secure gameplay loop is proven.

TypeScript is selected for the first milestone because SkyMP is built on SkyrimPlatform and the verified adapter is already TypeScript. Any missing server API must be demonstrated by a pinned-SDK compatibility probe before a native component is proposed.

## 3. Authority boundaries

### 3.1 SkyMP

SkyMP remains authoritative for live connections, actor presence, movement, combat, proximity, world-instance context, and live entity references.

### 3.2 Fastify authority backend

The existing backend remains authoritative for account and character identity, single-use admission tickets, durable bindings, currency, persistent inventory, world drops, world-cell state, idempotency, audit records, ordered outbox events, replay, and snapshots.

### 3.3 Game client

The Skyrim client is untrusted. It may submit input and render confirmed state. It must not:

- possess backend HMAC keys or server credentials;
- select its authoritative account or character identity;
- create trusted idempotency keys;
- calculate or apply durable gold, inventory, ownership, or world-state outcomes;
- execute model-generated Papyrus, console, SQL, URL, or backend commands;
- apply speculative durable mutations while a request is pending.

## 4. Components and package boundaries

### 4.1 Veloria SkyMP package

The repository will add an isolated `skymp-plugin/` workspace with:

- `src/server/`: trusted SkyMP lifecycle, admission, action routing, event channel, recovery, world-cell integration, and safe logging;
- `src/client/`: minimal SkyrimPlatform interaction and notification script;
- `src/runtime/`: narrow SkyMP SDK ports so framework-specific APIs are isolated and mockable;
- `src/config/`: strict public-client and secret-server configuration readers;
- `tests/`: contract, lifecycle, recovery, packaging, and SDK compatibility tests;
- `packaging/`: deterministic client/server layouts and manifest inputs.

The canonical backend protocol remains in the existing backend. The plugin consumes exported types and runtime clients rather than copying or redefining admission, action, result, event, acknowledgement, or snapshot contracts.

### 4.2 Client package

The client output is a compiled JavaScript plugin installed under `Data/Platform/Plugins`, plus a public settings file. It provides only:

- approved interaction capture;
- connection, synchronization, recovery, rejection, and result notifications;
- subtitles and controlled voice-session interaction for the NPC pilot;
- rendering of confirmed wallet and inventory values required by the first test.

It does not contain an API key, HMAC secret, raw ticket hash, authoritative actor identity, or private backend URL.

### 4.3 Separate AI-NPC component

Mantella-derived work will live in a separate public `veloria-mantella` repository or clearly separate public distribution. It is not copied invisibly into the private authority boundary.

The component is pinned to an audited Mantella v0.14 base, carries prominent attribution and modification notices, and remains available under AGPL-3.0 with corresponding source and installation information as required. Original Veloria NPC biographies and dialogue packs are authored separately; Mantella's wiki-derived character database is not used as the source of Veloria lore.

## 5. Supported platform and initial mod collection

### 5.1 Platform

- Steam Skyrim SE/AE 1.6.1170 only for the first staff alpha.
- One pinned SkyMP revision.
- The matching SkyrimPlatform runtime.
- Other game versions, GOG, VR, and older Skyrim runtimes are non-goals for the first milestone.

### 5.2 Required third-party foundation

The initial collection is deliberately small:

1. SkyMP, pinned to the tested revision.
2. Matching SkyrimPlatform runtime.
3. SKSE64 2.2.6 for Skyrim 1.6.1170.
4. Address Library, All in One, containing the 1.6.1170 database.
5. SSE Engine Fixes 7.0.10 AIO with a Veloria-tested configuration.
6. Crash Logger SSE AE VR.
7. SSE Display Tweaks with a locked stability-oriented configuration.
8. Animation Queue Fix.
9. More Informative Console 1.2.2, enabled only in staff diagnostic builds.
10. SkyUI 6.9.

### 5.3 Veloria-owned files

- `KingdomsOfVeloria.esm`: stable records and FormIDs owned by Veloria;
- `KingdomsOfVeloria.bsa`: approved Veloria assets;
- `VeloriaBridge.js`: minimal client integration;
- `VeloriaBridge-settings.txt`: non-secret public settings;
- trusted Veloria SkyMP server package, installed only on managed servers.

### 5.4 Launcher ownership

The launcher owns installation state and verifies the exact game version, mod/file versions, hashes, approved load order, required files, and unexpected executable or plugin content inside protected installation roots before enabling **Enter the Realm**. Runtime logs, crash reports, screenshots, shader caches, and explicitly approved user settings are outside the protected integrity set.

Nexus-hosted files are downloaded only through an approved Nexus flow or by an authenticated player-authorized download. The project records mod IDs, source links, authorship, version, file identity, dependency chain, permissions, and hashes. It does not redistribute third-party files without permission.

### 5.5 Deferred collection groups

The following remain disabled until separate multiplayer compatibility gates pass:

- HUD and equipment-display expansions;
- clothing, cloaks, bags, jewelry, armor, and weapon packs;
- Community Shaders, weather, lighting, and city-visual overhauls;
- cooking, brewing, fishing, survival, and job-content mods;
- Precision, dodge systems, behavior replacements, and combat-animation overhauls;
- city expansions, navmesh-changing mods, and Open Cities.

Each group is introduced independently so a mod defect cannot be mistaken for an authority-bridge defect.

### 5.6 Open-world city progression

The normal closed city cells are a temporary staff-alpha diagnostic boundary, not the intended final Veloria world. The secure two-player authority bridge must first pass in the smaller vanilla topology so connection, inventory, event-recovery, and actor-synchronization defects can be isolated without navmesh and worldspace changes.

After that core gate passes, Open Cities becomes a required compatibility milestone before expanding to the broader closed-beta cohort. The Open Cities profile must prove city-worldspace references, navmeshes, quests, actor presence, world-cell catalog mappings, performance budgets, disconnect recovery, and two-player state consistency. SkyMP may still partition or shard the open exterior world internally, but those server boundaries must be invisible to players and must not reintroduce city loading screens. Building interiors, homes, shops, dungeons, and other naturally separate cells may continue to load independently.

Immersive Citizens and the Open Cities edition of Populated Cities remain separate follow-on gates. They must not be enabled merely because Open Cities itself passes: each changes actor schedules or density and therefore requires its own synchronization, performance, and recovery evidence. Seasons of Skyrim is also separate and requires one server-authoritative season selection so clients cannot render different world seasons.

## 6. Admission and connection lifecycle

The lifecycle is:

`Starting -> Connecting -> Admitting -> Synchronizing -> Ready`

Recovery is:

`Ready -> Reconnecting -> Synchronizing -> Ready`

Terminal states are `Rejected` and `Disconnected`.

The pinned SkyMP revision exposes login data through SkyrimPlatform persistent storage before sending it as a custom packet. That path is not permitted for Veloria's opaque game ticket. The approved integration therefore uses a one-time account-link challenge and never delivers the game ticket to Skyrim.

The lifecycle is:

1. an unauthenticated SkyMP connection reaches the trusted server;
2. the server creates a cryptographically random, 60-second device challenge bound to its server identity and the current SkyMP connection GUID; the backend returns a long server-only redemption code and a short public user code;
3. the client receives only the public user code and fixed verification URI, then displays or opens the URI over HTTPS;
4. the authenticated Veloria account/launcher displays the realm and character and requires an explicit CSRF-protected approval;
5. approval mints the existing opaque single-use ticket inside the backend security boundary;
6. the HMAC-authenticated SkyMP server presents its server-only redemption code and atomically redeems the approved challenge, consumes the ticket, and receives the durable binding;
7. the server binds the backend character to the same still-live SkyMP GUID and retains the binding only for that connection's lifetime.

Device redemption codes and user codes are random, stored only as hashes, single-use, narrowly rate-limited, and expire after 60 seconds. Approval and redemption both verify the expected server, challenge state, expiry, and connection GUID. A changed or disconnected GUID invalidates the attempt. The browser page contains no ticket, device redemption code, or HMAC material, and approval does not trust a client-selected account, character, server, or actor reference.

The ticket must not appear in command-line arguments, logs, configuration, SkyrimPlatform storage, browser storage, plaintext files, or permanent credential storage. The implementation must not fall back to SkyMP's persistent `gameData.session` path. A later launcher deep-link may streamline the approval surface without changing this challenge contract.

## 7. Authoritative action and event flow

### 7.1 Actions

For gold, inventory, world drops, and world-cell operations:

1. the client sends untrusted interaction input to SkyMP;
2. the trusted server verifies presence, binding, capability, proximity, and world context as applicable;
3. the trusted server generates the idempotency and correlation identifiers;
4. the server submits the existing versioned action or world-cell command over HMAC-authenticated HTTPS;
5. the backend returns the durable canonical outcome;
6. the server applies or displays only the accepted authoritative result.

Response loss triggers replay of the same trusted request identity. It never creates a replacement action with a new economic effect.

### 7.2 Events

The server opens the existing authenticated WebSocket channel and validates every event schema, stream identity, sequence, digest, and event MAC. Events apply idempotently in exact order.

- duplicates are ignored safely;
- a sequence gap triggers deterministic replay;
- an unavailable or pruned replay triggers an authoritative snapshot;
- acknowledgements are issued only after successful application;
- rejected, unsigned, unknown, or malformed events fail closed.

### 7.3 Recovery

During reconnection, SkyMP continues to own movement and combat, but all durable gold, inventory, drop, and world-state input is disabled. The client displays a small reconciliation notice.

If durable authority cannot reconcile within 30 seconds during the staff alpha, the server disconnects the player safely. A crash may prevent graceful binding closure, so the backend's existing expiry and recovery mechanisms remain mandatory.

## 8. Configuration and secret handling

Server-only configuration contains the API origin, server identity, environment, TLS policy, versioned HMAC key-file path, and bounded lifecycle settings. It is validated strictly at startup and fails closed.

Client configuration contains only public display and interaction settings. Secrets are never built into JavaScript, BSA/ESM assets, launcher web content, or downloadable configuration.

Server HMAC keys remain in the approved versioned key-file model, readable only by the service identity. Staging keys are distinct from future production keys. Logs contain safe correlation IDs and state transitions but exclude tickets, HMAC material, personal information, raw voice audio, and raw signed payloads.

## 9. Immersive NPC pilot

### 9.1 Pilot NPC

The first NPC is a Veloria-owned **Realm Steward** placed in the controlled arrival area. The Steward can:

- hold natural text or push-to-talk conversations;
- answer from approved Veloria lore, server rules, jobs, towns, and basic economy information;
- render subtitles and generated speech;
- retain a small allow-listed memory separately for each backend character;
- suggest informational actions such as viewing rules, lore, or the planned job catalog;
- acknowledge confirmed authoritative outcomes.

The first pilot has no durable worker-assignment command. Employment, settlement labor, construction, and other NPC-directed mutations remain unavailable until each has its own approved versioned authority contract.

### 9.2 Dialogue packs

NPC content is data-driven and versioned. Each pack contains:

- permanent Veloria NPC ID and display name;
- authored biography, personality, goals, occupation, and relationships;
- approved lore and knowledge references;
- location and voice profile;
- opening, fallback, and unavailable dialogue;
- approved topics and a closed list of action proposals;
- content version and migration metadata.

Packs are schema-validated before deployment. New workers, merchants, guards, architects, mayors, and town councils can be added without modifying the dialogue engine.

Dialogue uses three explicit layers:

1. deterministic authored Veloria greetings, safety lines, action confirmations, and failure responses;
2. generated in-character conversation constrained by the NPC pack and approved lore retrieval;
3. a closed, strictly validated action-proposal schema that is never spoken into execution.

Authored lines take priority whenever the game requires a deterministic rule, consent, confirmation, rejection, or recovery message.

### 9.3 Multiplayer-safe dialogue flow

`Player input -> trusted SkyMP proximity/identity context -> Veloria AI service -> validated response -> subtitle/voice`

If an action is proposed:

`NPC proposal -> explicit player confirmation -> trusted SkyMP action -> authoritative backend result -> NPC acknowledgement`

The model never directly executes game actions. It cannot call arbitrary Papyrus, console commands, scripts, URLs, SQL, or backend routes. Gold, items, employment, construction, ownership, and world changes always use the same versioned authority contracts as non-AI actions. If no approved contract exists, the proposal is rejected rather than approximated. The first accepted confirmation flow is an informational UI action and performs no durable mutation.

### 9.4 Privacy and isolation

LLM, speech-to-text, and text-to-speech credentials are server-side. Raw microphone audio is processed ephemerally and is not retained by default. The service receives only sanitized approved context and the current character/NPC memory. Memory is keyed and isolated by backend character and NPC identity.

The AI service has no direct write access to authority-backend accounts, wallets, inventory, world cells, audits, action requests, or outbox tables. Its conversation memory uses a separate least-privilege store containing only the NPC ID, pseudonymous backend character ID, bounded summary, allow-listed facts, revision, retention timestamp, and consent state. Durable gameplay proposals return to the trusted SkyMP server and must pass the ordinary authority contracts.

AI unavailability does not prevent ordinary multiplayer. The Steward returns a deterministic unavailable line. Timeouts, prompt injection, forged NPC identity, hallucinated items, cross-player memory leakage, concurrent conversations, malformed tool output, and unauthorized action proposals fail closed and are covered by tests.

## 10. User experience

The launcher remains the primary polished surface, showing account, character, realm health, news, updates, integrity status, and one **Enter the Realm** action. The first release does not need a public server browser because Veloria is one managed realm.

The in-game interface remains restrained:

- small connection and recovery notices;
- confirmed success or rejection messages;
- minimal chat and player identity presentation;
- contextual interaction prompts;
- NPC subtitles and speaking state.

Large MMO HUD panels, markets, town management, employment boards, and governance interfaces are later features.

## 11. Testing strategy

### 11.1 Automated gates

- compile server and client against the pinned SkyMP/SkyrimPlatform revision;
- run an SDK compatibility probe for every used framework API;
- reject expired, reused, malformed, and wrong-server tickets;
- verify that no secret enters client output, package, logs, or repository fixtures;
- prove exact mod version, hash, load-order, missing-file, and unexpected-file handling;
- prove no speculative currency or inventory mutation;
- prove idempotent response-loss retries;
- prove ordered events, duplicate suppression, replay, snapshot recovery, and reconnect timeout;
- prove clean installation/removal and deterministic packaging;
- mock SkyMP engine ports for actor, proximity, world, UI, and disconnect behavior;
- test AI prompt injection, schema failures, memory isolation, concurrency, provider timeout, and action confirmation.

### 11.2 Disposable integration gate

With disposable MariaDB, Redis, Fastify, SkyMP adapter processes, and fictional credentials:

1. admit two distinct staff characters;
2. connect both through the real trusted adapter;
3. transfer gold while dropping the first response and prove one effect;
4. drop an item from player A and claim it with player B;
5. prove exact inventory conservation;
6. interrupt event delivery and reconcile through replay or snapshot;
7. acquire a world-cell lease and mutate an approved object;
8. restart the adapter and prove durable recovery;
9. run two isolated Steward conversations;
10. reject an unauthorized AI proposal and complete one approved confirmation flow.

### 11.3 Supervised real-Skyrim gate

Two staff PCs must:

- launch through the Veloria launcher on Skyrim 1.6.1170;
- pass exact mod and load-order verification;
- enter the same isolated realm with separate accounts;
- see each other and use SkyMP-owned movement;
- see confirmed wallet and inventory state;
- complete one gold transfer and one item drop/claim;
- reconnect after a controlled channel interruption;
- restart and recover the same durable state;
- converse with the Realm Steward without memory leakage;
- test AI timeout and unauthorized-action rejection;
- produce usable redacted logs.

Any conservation mismatch, unsigned event, unexplained disconnect, repeated crash, secret exposure, integrity bypass, cross-player memory leak, or unauthorized AI action is an immediate stop condition.

## 12. Rollout and non-goals

The first deployment is isolated, staff-only, disabled by default, and activated manually under the existing closed-alpha runbook. Passing tests does not automatically provision players, promote a release, sign a manifest, enable a cohort, or contact production.

The first milestone does not include:

- public registration or a public beta;
- movement/combat replacement or Fastify-side spatial authority;
- all-NPC AI, autonomous AI world changes, or unconfirmed AI actions;
- a large mod pack, Open Cities, city overhauls, or combat overhauls;
- settlements, worker simulation, banking, trading, governance, or construction UI;
- support for versions other than Steam Skyrim 1.6.1170;
- production secrets or production player data.

## 13. Success definition

The milestone succeeds when the pinned SkyMP server and minimal client run a real two-player staff session in Skyrim 1.6.1170, all durable state remains backend-authoritative and recoverable, the Realm Steward converses safely through isolated memories and confirmed actions, the launcher enforces the small approved collection, and every stop condition remains observable and fail-closed.

Only then may the project expand the mod list, NPC population, gameplay systems, and closed-alpha cohort.

## 14. Implementation reference sources

- SkyMP source and terms: <https://github.com/skyrim-multiplayer/skymp>
- SkyrimPlatform support and plugin guidance: <https://github.com/skyrim-multiplayer/skymp/blob/main/skyrim-platform/README.md>
- Mereth Roleplay mod-list and launcher benchmark: <https://www.merethroleplay.com/#modlist>
- Nexus Skyrim Special Edition catalog: <https://www.nexusmods.com/games/skyrimspecialedition>
- Mantella stable mod page: <https://www.nexusmods.com/skyrimspecialedition/mods/98631>
- Mantella source: <https://github.com/art-from-the-machine/Mantella>
- Mantella AGPL-3.0 license: <https://github.com/art-from-the-machine/Mantella/blob/main/LICENSE>

Every external binary, asset, voice model, dialogue corpus, and adapted client component requires a recorded source, version, license, distribution permission, and attribution review before entering the signed launcher manifest.
