# Veloria Launcher Manifest Generator Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a test-first Python command-line tool that validates an explicit Veloria release definition, hashes reviewed staging assets, emits a deterministic Manifest v2 document, and creates a detached Ed25519 signature.

**Architecture:** A small `veloria_manifest` package separates path/schema validation from asset hashing, canonical serialization, signing, and CLI behavior. The generator reads only explicitly listed managed assets and compatibility rules; it never assigns policies by extension or inventories ignored directories. Tests use temporary directories and ephemeral signing keys so no real Skyrim files or secrets enter the repository.

**Tech Stack:** Python 3.11+, standard library (`argparse`, `hashlib`, `json`, `pathlib`), `cryptography` Ed25519, `pytest`.

## Global Constraints

- Target Skyrim runtime is exactly `1.6.1170.0` and SKSE is exactly `2.2.6`.
- Public game target is `74.208.126.158:7777`.
- Public ticket endpoint is `https://account.kingdomsofveloria.com/auth/game-ticket`.
- `skymp_profile_id`, tickets, service secrets, database settings, and arbitrary player filenames never enter generated output or logs.
- `managed-strict` is permitted only when redistribution metadata is explicit.
- Paths are relative, forward-slash normalized, Windows case-insensitive unique, and unable to escape the staging root.
- Generated JSON is canonical UTF-8 with sorted keys and compact separators.
- Signing uses a detached Ed25519 signature; private keys are never committed.
- No GitHub deployment workflow or VPS mutation is part of this plan.

---

### Task 1: Project Skeleton and Strict Definition Validation

**Files:**
- Create: `pyproject.toml`
- Create: `src/veloria_manifest/__init__.py`
- Create: `src/veloria_manifest/validation.py`
- Create: `tests/test_validation.py`

**Interfaces:**
- Produces: `ValidationError(ValueError)`.
- Produces: `normalize_relative_path(value: str) -> str`.
- Produces: `validate_definition(data: object) -> dict[str, object]`.
- Consumes: an in-memory object decoded from a release-definition JSON file.

- [ ] **Step 1: Add packaging and pytest configuration**

Create `pyproject.toml` with Python `>=3.11`, runtime dependency `cryptography>=42,<46`, test dependency `pytest>=8,<9`, a console entry point `veloria-manifest = veloria_manifest.cli:main`, and pytest configured with `pythonpath = ["src"]`.

- [ ] **Step 2: Write failing path-validation tests**

Tests must require conversion of backslashes to forward slashes and rejection of empty paths, absolute paths, drive-prefixed paths, UNC paths, `.` segments, `..` segments, NUL bytes, and trailing slashes.

- [ ] **Step 3: Run the focused tests and confirm RED**

Run: `python -m pytest tests/test_validation.py -v`

Expected: collection fails because `veloria_manifest.validation` does not exist.

- [ ] **Step 4: Implement minimal path validation**

`normalize_relative_path` must return a normalized relative manifest path and raise `ValidationError` for every unsafe case. It must use `PurePosixPath` only after rejecting Windows drive and UNC syntax.

- [ ] **Step 5: Write failing definition-validation tests**

Tests must cover:

- required top-level keys and exact policy names;
- required runtime, endpoint, release, expiry, and signing-key metadata;
- lowercase 64-character SHA-256 format when a digest is supplied;
- HTTPS-only asset and help URLs;
- positive integer byte sizes;
- explicit redistribution class and license reference for every managed asset;
- rejection of duplicate component IDs and case-insensitive duplicate paths;
- rejection when an ignored pattern exactly shadows a managed destination;
- no secret/profile/ticket fields at any nesting level.

- [ ] **Step 6: Run definition tests and confirm RED**

Run: `python -m pytest tests/test_validation.py -v`

Expected: path tests pass and definition tests fail because `validate_definition` is absent.

- [ ] **Step 7: Implement minimal schema validation**

Return a normalized deep copy. Do not mutate the caller's object. Policy assignment remains explicit; no extension-based defaults are added.

- [ ] **Step 8: Run Task 1 tests and confirm GREEN**

Run: `python -m pytest tests/test_validation.py -v`

Expected: all validation tests pass.

- [ ] **Step 9: Commit Task 1**

```bash
git add pyproject.toml src/veloria_manifest/__init__.py src/veloria_manifest/validation.py tests/test_validation.py
git commit -m "feat: validate Veloria manifest definitions"
```

### Task 2: Deterministic Hashing and Manifest Generation

**Files:**
- Create: `src/veloria_manifest/generator.py`
- Create: `tests/test_generator.py`

**Interfaces:**
- Consumes: `validate_definition(data)` from Task 1.
- Produces: `sha256_file(path: Path) -> tuple[str, int]`.
- Produces: `build_manifest(definition: dict[str, object], staging_root: Path) -> dict[str, object]`.
- Produces: `canonical_json_bytes(manifest: dict[str, object]) -> bytes`.

- [ ] **Step 1: Write a failing real-hash test**

Create a temporary file containing `Veloria sample asset\n`. Assert the returned SHA-256 against `hashlib.sha256(content).hexdigest()` and assert the exact byte count.

- [ ] **Step 2: Run the hash test and confirm RED**

Run: `python -m pytest tests/test_generator.py::test_sha256_file_returns_real_digest_and_size -v`

Expected: fail because `generator.py` is absent.

- [ ] **Step 3: Implement streamed SHA-256 hashing**

Read files in fixed-size binary chunks. Never load an entire game asset into memory.

- [ ] **Step 4: Write failing generation tests**

Tests must prove that generation:

- hashes only explicitly listed managed files;
- replaces definition-time digest/size with the staging file's real values;
- rejects missing assets;
- rejects symlinks or reparse-point-like links escaping the staging root;
- preserves detect-only rules and ignored patterns without scanning them;
- sorts assets by stable component ID then normalized path;
- emits the exact supported runtime, game target, ticket endpoint, timestamps, and signing-key ID;
- produces identical canonical bytes for logically identical definitions with different input key ordering.

- [ ] **Step 5: Run generation tests and confirm RED**

Run: `python -m pytest tests/test_generator.py -v`

Expected: real-hash test passes and generation tests fail because generation functions are absent.

- [ ] **Step 6: Implement minimal generation and canonical serialization**

Resolve every managed path against `staging_root`, verify the resolved target remains inside that root, require a regular non-symlink file, hash it, and create the normalized manifest. Serialize with `json.dumps(manifest_object, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")`.

- [ ] **Step 7: Run Task 2 tests and confirm GREEN**

Run: `python -m pytest tests/test_generator.py -v`

Expected: all generator tests pass.

- [ ] **Step 8: Commit Task 2**

```bash
git add src/veloria_manifest/generator.py tests/test_generator.py
git commit -m "feat: generate deterministic Veloria manifests"
```

### Task 3: Detached Ed25519 Signing and Verification

**Files:**
- Create: `src/veloria_manifest/signing.py`
- Create: `tests/test_signing.py`

**Interfaces:**
- Produces: `load_private_key(path: Path) -> Ed25519PrivateKey` for PEM PKCS8 Ed25519 keys only.
- Produces: `sign_detached(payload: bytes, private_key: Ed25519PrivateKey) -> bytes`.
- Produces: `verify_detached(payload: bytes, signature: bytes, public_key: Ed25519PublicKey) -> bool`.

- [ ] **Step 1: Write failing signing tests**

Generate an ephemeral Ed25519 key in the test. Assert a 64-byte signature verifies for the original payload, fails for a modified payload, and fails under a different public key. Assert RSA and malformed PEM files are rejected.

- [ ] **Step 2: Run signing tests and confirm RED**

Run: `python -m pytest tests/test_signing.py -v`

Expected: fail because `signing.py` is absent.

- [ ] **Step 3: Implement minimal signing functions**

Use only `cryptography.hazmat.primitives.asymmetric.ed25519`. Return `False` only for `InvalidSignature`; malformed keys raise a clear `ValueError` without printing key material.

- [ ] **Step 4: Run Task 3 tests and confirm GREEN**

Run: `python -m pytest tests/test_signing.py -v`

Expected: all signing tests pass.

- [ ] **Step 5: Commit Task 3**

```bash
git add src/veloria_manifest/signing.py tests/test_signing.py
git commit -m "feat: sign Veloria manifests with Ed25519"
```

### Task 4: Safe CLI and Sample Release

**Files:**
- Create: `src/veloria_manifest/cli.py`
- Create: `tests/test_cli.py`
- Create: `samples/staging/Data/Veloria/sample-core.txt`
- Create: `samples/release-definition.json`
- Create: `.gitignore`
- Modify: `README.md`

**Interfaces:**
- Consumes: validation, generator, and signing interfaces from Tasks 1-3.
- Produces: CLI `veloria-manifest generate --definition PATH --staging-root PATH --private-key PATH --output PATH --signature-output PATH`.
- Produces: exit code `0` on success and nonzero with a sanitized error on failure.

- [ ] **Step 1: Write failing CLI tests**

Tests invoke `main(argument_list)` with a temporary staging tree and ephemeral PEM key. Assert creation of canonical `manifest.json` and a raw 64-byte `manifest.json.sig`. Assert failures do not leave partial output files and never include private-key contents.

- [ ] **Step 2: Run CLI tests and confirm RED**

Run: `python -m pytest tests/test_cli.py -v`

Expected: fail because `cli.py` is absent.

- [ ] **Step 3: Implement atomic CLI output**

Write each output to a sibling temporary file, flush and close it, then replace the final destination only after both manifest generation and signing succeed. Remove temporary files on failure.

- [ ] **Step 4: Add a legally safe sample definition and asset**

The sample asset is plain Veloria-owned text. Its release definition uses `managed-strict`, identifies its redistribution class as `veloria-owned`, includes a repository-relative license reference, and contains no Skyrim or third-party binaries.

- [ ] **Step 5: Update documentation**

Document Python setup, test execution, ephemeral Ed25519 test-key generation, sample generation, output verification, and the rule that production signing keys belong only in an approved secret store.

- [ ] **Step 6: Run the CLI tests and full suite**

Run: `python -m pytest -v`

Expected: all tests pass with no warnings or secret output.

- [ ] **Step 7: Run the safe sample end to end**

Generate a temporary Ed25519 key outside the repository, run the CLI against `samples/staging`, verify both outputs exist, verify the manifest digest against the sample file, and delete the temporary private key after verification.

- [ ] **Step 8: Commit Task 4**

```bash
git add .gitignore README.md pyproject.toml src tests samples
git commit -m "feat: add guarded manifest generator CLI"
```

### Task 5: Final Security and Repository Verification

**Files:**
- Modify only files identified by failing checks from Tasks 1-4.

**Interfaces:**
- Consumes: the complete generator CLI.
- Produces: a clean, tested repository ready for a separate CI/CD design review.

- [ ] **Step 1: Run placeholder and secret scans**

Search tracked files for `TODO`, `TBD`, ellipsis hashes, private-key PEM headers, ticket values, service secrets, database URLs, and the previously exposed credential pattern. Any match must be explained or removed before publishing.

- [ ] **Step 2: Run all tests in a clean virtual environment**

Create a fresh virtual environment, install the project with test dependencies, and run `python -m pytest -v`.

- [ ] **Step 3: Verify package and CLI behavior**

Run `python -m build` after installing `build`, inspect the wheel contents, install the wheel into a second clean environment, and run `veloria-manifest --help` plus the safe sample generation.

- [ ] **Step 4: Review the complete diff**

Confirm no Bethesda files, third-party mod binaries, signing keys, generated manifests, signatures, deployment credentials, or unrelated workspace changes are tracked.

- [ ] **Step 5: Commit any verification-only corrections**

```bash
git add <only-the-corrected-files>
git commit -m "test: harden manifest generator verification"
```

- [ ] **Step 6: Push only after explicit verification**

Push `main` to the private `gameforgecollective/kingdoms-of-veloria` repository after the full suite, package inspection, secret scan, and sample generation all pass.
