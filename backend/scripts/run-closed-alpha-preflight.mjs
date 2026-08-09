#!/usr/bin/env node
import { runClosedAlphaPreflightCli } from "../dist/bridge/rollout/closed-alpha-preflight-cli.js";

process.exitCode = await runClosedAlphaPreflightCli({ env: process.env, stdout: process.stdout });
