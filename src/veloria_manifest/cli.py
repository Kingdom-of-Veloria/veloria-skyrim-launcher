"""Command-line interface for guarded manifest generation."""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Sequence

from .generator import build_manifest, canonical_json_bytes
from .signing import load_private_key, sign_detached
from .validation import ValidationError, validate_release_window


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="veloria-manifest")
    commands = parser.add_subparsers(dest="command", required=True)
    generate = commands.add_parser("generate", help="generate and sign a reviewed manifest")
    generate.add_argument("--definition", type=Path, required=True)
    generate.add_argument("--staging-root", type=Path, required=True)
    generate.add_argument("--private-key", type=Path, required=True)
    generate.add_argument("--output", type=Path, required=True)
    generate.add_argument("--signature-output", type=Path, required=True)
    return parser


def _temporary_sibling(destination: Path, payload: bytes) -> Path:
    destination.parent.mkdir(parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(prefix=f".{destination.name}.", suffix=".tmp", dir=destination.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise
    return temporary


def _generate(arguments: argparse.Namespace) -> int:
    if arguments.output.resolve() == arguments.signature_output.resolve():
        raise ValidationError("manifest and signature outputs must be different paths")
    definition = json.loads(arguments.definition.read_text(encoding="utf-8"))
    manifest = build_manifest(definition, arguments.staging_root)
    validate_release_window(manifest, datetime.now(timezone.utc))
    payload = canonical_json_bytes(manifest)
    signature = sign_detached(payload, load_private_key(arguments.private_key))
    manifest_temp: Path | None = None
    signature_temp: Path | None = None
    try:
        manifest_temp = _temporary_sibling(arguments.output, payload)
        signature_temp = _temporary_sibling(arguments.signature_output, signature)
        signature_temp.replace(arguments.signature_output)
        signature_temp = None
        manifest_temp.replace(arguments.output)
        manifest_temp = None
    finally:
        if manifest_temp is not None:
            manifest_temp.unlink(missing_ok=True)
        if signature_temp is not None:
            signature_temp.unlink(missing_ok=True)
    print(f"Generated signed manifest: {arguments.output}")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    try:
        arguments = _parser().parse_args(argv)
        if arguments.command == "generate":
            return _generate(arguments)
        raise ValidationError("unsupported command")
    except (json.JSONDecodeError, OSError, TypeError, ValidationError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
