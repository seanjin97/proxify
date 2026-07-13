#!/usr/bin/env node
import { cliMain } from "./cli-main.ts";

process.umask(0o077);
process.exitCode = await cliMain();
