#!/usr/bin/env node
// Encrypts any text file into a .smem.md secure-memory document — the same
// format the Chrome extension exports. Useful for encrypting arbitrary
// content (e.g. an AI session transcript) to share with other agents.
//
//   node tools/encrypt.mjs <file|-> [--out <path>] [--hint <text>]
//
// Interactive terminals: prompts for the password (hidden, confirmed twice).
// Non-interactive contexts: reads the SMEM_PASSWORD environment variable —
// note that putting a password in a command line or agent conversation
// exposes it; prefer running this yourself in a terminal.
// '-' reads the plaintext from stdin and writes the result to stdout.
//
// Requires Node >= 20 (global WebCrypto). Zero dependencies.

import { readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { encryptText } from '../extension/src/lib/crypto.js';
import { wrapEnvelopeMarkdown } from '../extension/src/lib/export.js';
import { getPassword } from './cli-utils.mjs';

function usage(code) {
  console.error('Usage: node tools/encrypt.mjs <file|-> [--out <path>] [--hint <text>]');
  process.exit(code);
}

const args = process.argv.slice(2);
if (args.length === 0 || args.includes('--help') || args.includes('-h')) usage(args.length ? 0 : 1);

function takeOption(name) {
  const idx = args.indexOf(name);
  if (idx === -1) return null;
  const value = args[idx + 1];
  if (!value) usage(1);
  args.splice(idx, 2);
  return value;
}

const outPath = takeOption('--out');
const hint = takeOption('--hint');
const [input] = args;
if (!input) usage(1);
if (input === '-' && process.stdin.isTTY) {
  console.error("'-' reads plaintext from a pipe; typing it on a TTY is not supported. Pass a file instead.");
  process.exit(1);
}

const plaintext =
  input === '-'
    ? await new Promise((resolve, reject) => {
        let data = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (c) => (data += c));
        process.stdin.on('end', () => resolve(data));
        process.stdin.on('error', reject);
      })
    : await readFile(input, 'utf8');

if (!plaintext.trim()) {
  console.error('Input is empty — nothing to encrypt.');
  process.exit(2);
}

const password = await getPassword({ confirm: true, minLength: 8 });
const envelope = await encryptText(plaintext, password, hint ? { hint } : {});
const output = wrapEnvelopeMarkdown(envelope);

if (input === '-' && !outPath) {
  process.stdout.write(output);
} else {
  const target = outPath ?? `${input.replace(/\.(md|txt|json)$/i, '')}.smem.md`;
  await writeFile(target, output, 'utf8');
  console.error(`Encrypted to ${target}`);
}
