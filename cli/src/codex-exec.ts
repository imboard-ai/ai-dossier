import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import type { AgentRunUsage } from '@ai-dossier/core';

const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const TERMINATION_GRACE_MS = 5_000;

type ExecOutcome = { text: string; usage: AgentRunUsage } | { status: number; cause: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function sumTokens(total: number | null = 0, count: unknown): number | null {
  if (total === null || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    return null;
  }
  const sum = total + count;
  return sum <= 1e15 ? sum : null;
}

function readEvents(bytes: Buffer): ExecOutcome {
  const malformed = { status: 2, cause: 'Codex produced malformed JSONL output.' };
  let stream: string;
  try {
    stream = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return malformed;
  }
  let state: 'new' | 'thread' | 'turn' | 'complete' = 'new';
  let finalAnswer: string | undefined;
  let unphasedAnswer: string | undefined;
  let usage: AgentRunUsage | undefined;
  for (const line of stream.split('\n')) {
    if (!line.trim()) continue;
    let event: Record<string, unknown> | null;
    try {
      event = asRecord(JSON.parse(line));
    } catch {
      return malformed;
    }
    if (!event) return malformed;
    switch (event.type) {
      case 'error':
      case 'turn.failed':
        return { status: 2, cause: 'Codex reported an agent failure.' };
      case 'thread.started':
        if (state !== 'new' || typeof event.thread_id !== 'string' || !event.thread_id.trim()) {
          return malformed;
        }
        state = 'thread';
        break;
      case 'turn.started':
        if (state !== 'thread' && state !== 'complete') return malformed;
        // A configured Codex goal can advance to another turn in the same exec.
        finalAnswer = undefined;
        unphasedAnswer = undefined;
        state = 'turn';
        break;
      case 'item.started':
      case 'item.updated':
      case 'item.completed': {
        const item = asRecord(event.item);
        if (state !== 'turn' || typeof item?.id !== 'string' || typeof item.type !== 'string') {
          return malformed;
        }
        if (event.type === 'item.completed' && item.type === 'agent_message') {
          if (typeof item.text !== 'string') return malformed;
          if (item.phase === 'final_answer') finalAnswer = item.text;
          else if (item.phase == null) unphasedAnswer = item.text;
        }
        break;
      }
      case 'turn.completed': {
        if (state !== 'turn') return malformed;
        const counts = asRecord(event.usage);
        if (!counts) return malformed;
        usage = {
          model: null,
          input_tokens: sumTokens(usage?.input_tokens, counts.input_tokens),
          output_tokens: sumTokens(usage?.output_tokens, counts.output_tokens),
          reasoning_tokens: sumTokens(usage?.reasoning_tokens, counts.reasoning_output_tokens),
          cache_creation_tokens: sumTokens(
            usage?.cache_creation_tokens,
            counts.cache_write_input_tokens
          ),
          cache_read_tokens: sumTokens(usage?.cache_read_tokens, counts.cached_input_tokens),
          total_cost_usd: null,
          result_text: null,
        };
        state = 'complete';
        break;
      }
      default:
        return malformed;
    }
  }
  const text = finalAnswer ?? unphasedAnswer;
  if (state !== 'complete' || !usage || !text?.trim()) {
    return { status: 2, cause: 'Codex output ended without a completed turn and final response.' };
  }
  return { text, usage: { ...usage, result_text: text } };
}

function interrupted(signal: NodeJS.Signals): ExecOutcome {
  return {
    status: 128 + os.constants.signals[signal],
    cause: `Codex was interrupted (${signal}).`,
  };
}

export async function runHeadlessCodex(
  args: string[],
  verifiedFile: string,
  env: NodeJS.ProcessEnv
): Promise<ExecOutcome> {
  // Hand the verified file directly to stdin. Raw stderr can contain credentials.
  const stdin = fs.openSync(verifiedFile, 'r');
  try {
    const child = spawn('codex', args, { stdio: [stdin, 'pipe', 'ignore'], env });
    return await new Promise<ExecOutcome>((resolve) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      let launchError: string | undefined;
      let cancellation: NodeJS.Signals | undefined;
      let escalation: ReturnType<typeof setTimeout> | undefined;

      function cancel(signal: NodeJS.Signals): void {
        if (cancellation) return;
        cancellation = signal;
        child.kill(signal);
        escalation = setTimeout(() => child.kill('SIGKILL'), TERMINATION_GRACE_MS);
      }
      process.on('SIGINT', cancel);
      process.on('SIGTERM', cancel);
      process.on('SIGHUP', cancel);

      child.stdout?.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_OUTPUT_BYTES) {
          child.kill('SIGKILL');
        } else if (!cancellation) {
          chunks.push(chunk);
        }
      });
      child.once('error', (error: NodeJS.ErrnoException) => {
        launchError =
          error.code === 'ENOENT'
            ? 'Codex executable not found. Install the Codex CLI and put codex on PATH.'
            : 'Could not launch Codex.';
      });
      child.once('close', (code, signal) => {
        process.off('SIGINT', cancel);
        process.off('SIGTERM', cancel);
        process.off('SIGHUP', cancel);
        clearTimeout(escalation);

        if (cancellation) resolve(interrupted(cancellation));
        else if (bytes > MAX_OUTPUT_BYTES) {
          resolve({ status: 2, cause: 'Codex output exceeded the headless capture limit.' });
        } else if (signal) resolve(interrupted(signal));
        else if (launchError) resolve({ status: 2, cause: launchError });
        else if (code !== 0) {
          resolve({ status: code ?? 2, cause: 'Codex exited unsuccessfully.' });
        } else resolve(readEvents(Buffer.concat(chunks)));
      });
    });
  } finally {
    fs.closeSync(stdin);
  }
}
