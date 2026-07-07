// Shared helpers for the encrypt/decrypt CLIs. Zero dependencies.

import process from 'node:process';

/**
 * Prompt for a secret on the terminal with echo disabled. Handles pasted
 * input correctly: raw-mode stdin delivers a paste as one multi-character
 * chunk, so input is processed character by character.
 */
export function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const { stdin, stderr } = process;
    stderr.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const finish = (fn, arg) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      stderr.write('\n');
      fn(arg);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        switch (ch) {
          case '\n':
          case '\r':
          case '\u0004': // Ctrl-D
            finish(resolve, value);
            return;
          case '\u0003': // Ctrl-C
            finish(reject, new Error('aborted'));
            return;
          case '\u007f': // Backspace
            value = value.slice(0, -1);
            break;
          default:
            value += ch;
        }
      }
    };
    stdin.on('data', onData);
  });
}

/**
 * Resolve the password: SMEM_PASSWORD env var first (non-interactive/agent
 * contexts), otherwise a hidden terminal prompt — with confirmation when
 * `confirm` is set (encryption). Exits the process when neither is possible.
 */
export async function getPassword({ confirm = false, minLength = 0 } = {}) {
  if (process.env.SMEM_PASSWORD) return process.env.SMEM_PASSWORD;
  if (!process.stdin.isTTY) {
    console.error(
      'No interactive terminal and SMEM_PASSWORD is not set.\n' +
        'Run this tool in a terminal, or export SMEM_PASSWORD first.',
    );
    process.exit(2);
  }
  for (;;) {
    const password = await promptHidden('Password: ');
    if (minLength && password.length < minLength) {
      console.error(`Password must be at least ${minLength} characters.`);
      continue;
    }
    if (!confirm) return password;
    const again = await promptHidden('Confirm password: ');
    if (password === again) return password;
    console.error('Passwords do not match, try again.');
  }
}
