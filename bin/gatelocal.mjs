#!/usr/bin/env node
// Entry point for the installed package: GateLocal ships its TypeScript sources and has no
// build step, so this registers the tsx loader in-process and then runs the CLI.
import { register } from 'tsx/esm/api';

// The checked repository's tsconfig.json must not redirect GateLocal's own imports to its files.
register({ tsconfig: false });
await import('../src/cli.ts');
