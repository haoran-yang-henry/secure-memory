#!/usr/bin/env node
// Companion decryptor for .smem.md files exported by the Secure Memory extension.
//
//   node tools/decrypt.mjs <file> [--out <path>]
//
// Interactive terminals: prompts for the password with echo disabled, so the
// password never appears on screen or in an AI agent's conversation context.
// Non-interactive (agent/CI) contexts: reads the SMEM_PASSWORD environment
// variable instead.
//
// Requires Node >= 20 (global WebCrypto). Zero dependencies.

import { readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { decryptEnvelope } from '../extension/src/lib/crypto.js';
import { parseEnvelopeFromText } from '../extension/src/lib/export.js';

function usage(code) {
  console.error('Usage: node tools/decrypt.mjs <file.smem.md> [--out <path>]');
  process.exit(code);
}

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stderr } = process;
    stderr.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      switch (ch) {
        case '\n':
        case '\r':
        case '\u0004': // Ctrl-D
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stderr.write('\n');
          resolve(value);
          break;
        case '\u0003': // Ctrl-C
          stdin.setRawMode(false);
          stdin.off('data', onData);
          stderr.write('\n');
          reject(new Error('aborted'));
          break;
        case '\u007f': // Backspace
          value = value.slice(0, -1);
          break;
        default:
          value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function getPassword() {
  if (process.env.SMEM_PASSWORD) return process.env.SMEM_PASSWORD;
  if (!process.stdin.isTTY) {
    console.error(
      'No interactive terminal and SMEM_PASSWORD is not set.\n' +
        'Ask the file owner to run this tool in a terminal, or export SMEM_PASSWORD first.',
    );
    process.exit(2);
  }
  return promptHidden('Password: ');
}

const args = process.argv.slice(2);
if (args.length === 0 || args.includes('--help') || args.includes('-h')) usage(args.length ? 0 : 1);

const outIdx = args.indexOf('--out');
const outPath = outIdx !== -1 ? args[outIdx + 1] : null;
if (outIdx !== -1 && !outPath) usage(1);
const file = args.find((a, i) => a !== '--out' && (outIdx === -1 || i !== outIdx + 1));
if (!file) usage(1);

const text = await readFile(file, 'utf8');
const envelope = parseEnvelopeFromText(text);
if (!envelope) {
  console.error(`${file}: no secure-memory envelope found — is this an exported .smem.md file?`);
  process.exit(2);
}
if (envelope.hint) console.error(`Password hint: ${envelope.hint}`);

const password = await getPassword();
let plaintext;
try {
  plaintext = await decryptEnvelope(envelope, password);
} catch (err) {
  console.error(err.message.startsWith('DECRYPT_FAILED') ? 'Wrong password or corrupted file.' : err.message);
  process.exit(3);
}

if (outPath) {
  await writeFile(outPath, plaintext, 'utf8');
  console.error(`Decrypted to ${outPath}`);
} else {
  process.stdout.write(plaintext);
}
