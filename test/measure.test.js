const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { isUserTurn, measureFile, RECEIPT_TOKENS } = require('../tools/measure.js');

function tmpTranscript(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-'));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

function assistantMsg(usage, content) {
  return { type: 'assistant', message: { usage, content } };
}

for (const args of [['--dir'], ['--dir', '--json']]) {
  test('CLI rejects a missing path for ' + args.join(' '), t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'projects'));
    fs.writeFileSync(path.join(dir, 'projects', 'session.jsonl'), JSON.stringify(
      assistantMsg({ output_tokens: 50 }, [{ type: 'text', text: 'hello' }])
    ) + '\n');

    const result = spawnSync(process.execPath, [path.join(__dirname, '../tools/measure.js'), ...args], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: dir }
    });

    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Error: --dir requires a path\./);
    assert.match(result.stderr, /Usage: node tools\/measure\.js \[--dir <path>\] \[--json\]/);
  });
}

for (const args of [[], ['--json']]) {
  test('CLI rejects a nonexistent directory ' + args.join(' '), t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const missing = path.join(dir, 'missing');

    const result = spawnSync(process.execPath, [path.join(__dirname, '../tools/measure.js'), '--dir', missing, ...args], {
      encoding: 'utf8'
    });

    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Error: ENOENT:/);
    assert.ok(result.stderr.includes(missing));
  });

  test('CLI accepts an existing empty directory ' + args.join(' '), t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const result = spawnSync(process.execPath, [path.join(__dirname, '../tools/measure.js'), '--dir', dir, ...args], {
      encoding: 'utf8'
    });

    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    if (args.includes('--json')) {
      const measured = JSON.parse(result.stdout);
      assert.equal(measured.sessions, 0);
      assert.equal(measured.visible, 0);
    } else {
      assert.equal(result.stdout.trim(), 'No transcripts with usage data found under ' + dir);
    }
  });

  test('CLI measures an explicit directory ' + args.join(' '), t => {
    const file = tmpTranscript([
      assistantMsg({ output_tokens: 50 }, [{ type: 'text', text: 'hello' }])
    ]);
    const dir = path.dirname(file);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const result = spawnSync(process.execPath, [path.join(__dirname, '../tools/measure.js'), '--dir', dir, ...args], {
      encoding: 'utf8'
    });

    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    if (args.includes('--json')) {
      const measured = JSON.parse(result.stdout);
      assert.equal(measured.sessions, 1);
      assert.equal(measured.prose, 50);
      assert.equal(measured.visible, 50);
    } else {
      assert.match(result.stdout, /1 sessions · 1 turns · 1 assistant messages/);
    }
  });
}

for (const operation of ['statSync', 'readFileSync']) {
  test('CLI skips EACCES from ' + operation + ' and measures readable transcripts as JSON', t => {
    const file = tmpTranscript([
      assistantMsg({ output_tokens: 50 }, [{ type: 'text', text: 'hello' }])
    ]);
    const dir = path.dirname(file);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const unreadable = path.join(dir, '000-unreadable.jsonl');
    fs.writeFileSync(unreadable, JSON.stringify(
      assistantMsg({ output_tokens: 1000 }, [{ type: 'text', text: 'unreadable session' }])
    ) + '\n');
    const preload = path.join(dir, 'deny-access.cjs');
    // Inject EACCES so the regression is deterministic on Windows and as root.
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      const original = fs.${operation};
      fs.${operation} = function(file, ...args) {
        if (file === ${JSON.stringify(unreadable)}) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return original.call(this, file, ...args);
      };
    `);

    const result = spawnSync(process.execPath, [
      '--require', preload, path.join(__dirname, '../tools/measure.js'), '--dir', dir, '--json'
    ], { encoding: 'utf8' });

    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.equal(result.stderr.trim(), 'Warning: skipping ' + unreadable + ': EACCES: permission denied');
    assert.deepEqual(JSON.parse(result.stdout), {
      prose: 50, work: 0, thinking: 0, turns: 1, messages: 1, saved: 50 - RECEIPT_TOKENS,
      sessions: 1, visible: 50, proseShare: 100, cut: 50, medianProsePerTurn: 50
    });
  });
}

test('CLI warns about transcripts over 200 MiB while measuring smaller files as JSON', t => {
  const file = tmpTranscript([
    assistantMsg({ output_tokens: 50 }, [{ type: 'text', text: 'hello' }])
  ]);
  const dir = path.dirname(file);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const oversized = path.join(dir, 'oversized.jsonl');
  fs.writeFileSync(oversized, JSON.stringify(
    assistantMsg({ output_tokens: 1000 }, [{ type: 'text', text: 'large session' }])
  ));
  // Trailing whitespace keeps the oversized record valid without a huge allocation.
  const padding = Buffer.alloc(1024 * 1024, ' ');
  const maxFileBytes = 200 * 1024 * 1024;
  for (let bytes = 0; bytes < maxFileBytes; bytes += padding.length) fs.appendFileSync(oversized, padding);
  fs.appendFileSync(oversized, '\n');
  assert.ok(fs.statSync(oversized).size > maxFileBytes);

  const result = spawnSync(process.execPath, [path.join(__dirname, '../tools/measure.js'), '--dir', dir, '--json'], {
    encoding: 'utf8'
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.ok(result.stderr.includes(oversized));
  assert.match(result.stderr, /exceeds size limit of 209715200 bytes/);
  const measured = JSON.parse(result.stdout);
  assert.equal(measured.sessions, 1);
  assert.equal(measured.messages, 1);
  assert.equal(measured.prose, 50);
  assert.equal(measured.visible, 50);
});

test('CLI measures 200000 turns in a single transcript under 200 MiB as JSON', t => {
  const turns = 200000;
  const outputTokens = 100;
  const file = tmpTranscript([
    { type: 'user', message: { content: 'task' } },
    assistantMsg({ output_tokens: outputTokens }, [{ type: 'text', text: 'done' }])
  ]);
  const dir = path.dirname(file);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').repeat(turns));
  assert.ok(fs.statSync(file).size < 200 * 1024 * 1024);

  const result = spawnSync(process.execPath, [path.join(__dirname, '../tools/measure.js'), '--dir', dir, '--json'], {
    encoding: 'utf8'
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const measured = JSON.parse(result.stdout);
  assert.equal(measured.sessions, 1);
  assert.equal(measured.turns, turns);
  assert.equal(measured.messages, turns);
  assert.equal(measured.prose, turns * outputTokens);
  assert.equal(measured.medianProsePerTurn, outputTokens);
});

for (const [tokens, median] of [
  [[], 0],
  [[100], 100],
  [[100, 300], 200],
  [[300, 100, 200], 200],
  [[101, 100], 100.5]
]) {
  test('CLI reports median prose ' + median + ' for turn tokens ' + JSON.stringify(tokens), t => {
    const file = tmpTranscript(tokens.flatMap(output_tokens => [
      { type: 'user', message: { content: 'task' } },
      assistantMsg({ output_tokens }, [{ type: 'text', text: 'done' }])
    ]));
    const dir = path.dirname(file);
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const result = spawnSync(process.execPath, [path.join(__dirname, '../tools/measure.js'), '--dir', dir, '--json'], {
      encoding: 'utf8'
    });

    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    const measured = JSON.parse(result.stdout);
    assert.equal(measured.turns, tokens.length);
    assert.equal(measured.medianProsePerTurn, median);
  });
}

test('CLI includes tool-only turns in the turn count and median prose', t => {
  const file = tmpTranscript([
    { type: 'user', message: { content: 'first task' } },
    assistantMsg({ output_tokens: 100 }, [{ type: 'tool_use', name: 'Read', input: {} }]),
    { type: 'user', message: { content: 'second task' } },
    assistantMsg({ output_tokens: 100 }, [{ type: 'tool_use', name: 'Read', input: {} }]),
    { type: 'user', message: { content: 'third task' } },
    assistantMsg({ output_tokens: 300 }, [{ type: 'text', text: 'done' }])
  ]);
  const dir = path.dirname(file);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const result = spawnSync(process.execPath, [path.join(__dirname, '../tools/measure.js'), '--dir', dir, '--json'], {
    encoding: 'utf8'
  });

  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  const measured = JSON.parse(result.stdout);
  assert.equal(measured.turns, 3);
  assert.equal(measured.medianProsePerTurn, 0);
  assert.equal(measured.prose, 300);
  assert.equal(measured.work, 200);
  assert.equal(measured.saved, 300 - RECEIPT_TOKENS);
});

test('isUserTurn identifies a real user turn', () => {
  assert.equal(isUserTurn({ type: 'user', message: { content: 'fix the bug' } }), true);
  assert.equal(isUserTurn({ type: 'user', message: { content: [{ type: 'text', text: 'hi' }] } }), true);
});

test('isUserTurn rejects tool results and non-user records', () => {
  assert.equal(isUserTurn({ type: 'assistant', message: { content: 'hi' } }), false);
  assert.equal(isUserTurn({
    type: 'user',
    message: { content: [{ type: 'tool_result', content: 'ok' }] }
  }), false);
});

test('measureFile returns null for a file with no usage records', () => {
  const file = tmpTranscript([{ type: 'user', message: { content: 'hello' } }]);
  assert.equal(measureFile(file), null);
});

test('measureFile ignores unparsable lines and blank lines', () => {
  const file = tmpTranscript([]);
  fs.writeFileSync(file, '\nnot json\n' + JSON.stringify(
    assistantMsg({ output_tokens: 10 }, [{ type: 'text', text: 'ok' }])
  ) + '\n');
  const m = measureFile(file);
  assert.equal(m.messages, 1);
  assert.equal(m.prose, 10);
});

test('measureFile ignores JSON values that are not records', () => {
  const file = tmpTranscript([
    null, true, 42, 'not a record', [],
    assistantMsg({ output_tokens: 10 }, [{ type: 'text', text: 'ok' }])
  ]);
  const m = measureFile(file);
  assert.equal(m.messages, 1);
  assert.equal(m.prose, 10);
});

test('measureFile ignores non-array assistant content and continues measuring', () => {
  const file = tmpTranscript([
    ...[null, true, 42, 'not blocks', {}].map(content =>
      assistantMsg({ output_tokens: 50 }, content)),
    assistantMsg({ output_tokens: 10 }, [{ type: 'text', text: 'ok' }])
  ]);
  const m = measureFile(file);
  assert.equal(m.messages, 6);
  assert.equal(m.prose, 10);
  assert.equal(m.work, 0);
});

test('measureFile ignores null blocks while preserving tool results and turn totals', () => {
  const file = tmpTranscript([
    { type: 'user', message: { content: [null, { type: 'text', text: 'do the thing' }] } },
    assistantMsg({ output_tokens: 30 }, [null, { type: 'text', text: 'working' }]),
    { type: 'user', message: { content: [null, { type: 'tool_result', content: 'ok' }] } },
    assistantMsg({ output_tokens: 20 }, [null, { type: 'tool_use', name: 'Read', input: {} }]),
    assistantMsg({ output_tokens: 40 }, [{ type: 'text', text: 'done' }, null]),
    { type: 'user', message: { content: [{ type: 'text', text: 'next task' }, null] } }
  ]);
  const m = measureFile(file);
  assert.equal(m.messages, 3);
  assert.equal(m.prose, 70);
  assert.equal(m.work, 20);
  assert.equal(m.turns, 1);
  assert.deepEqual(m.perTurn, [70]);
  assert.equal(m.saved, 30 + 15);
});

test('measureFile splits prose vs work by serialized character share', () => {
  const text = [{ type: 'text', text: 'a'.repeat(10) }];      // ~30 chars serialized
  const tool = [{ type: 'tool_use', name: 'Read', input: { a: 1 } }]; // ~30 chars serialized
  const file = tmpTranscript([
    assistantMsg({ output_tokens: 100 }, [...text, ...tool])
  ]);
  const m = measureFile(file);
  assert.equal(m.prose + m.work, 100);
  assert.ok(m.prose > 0 && m.work > 0);
});

test('measureFile excludes thinking tokens from visible output', () => {
  const file = tmpTranscript([
    assistantMsg(
      { output_tokens: 100, output_tokens_details: { thinking_tokens: 40 } },
      [{ type: 'text', text: 'hi' }]
    )
  ]);
  const m = measureFile(file);
  assert.equal(m.thinking, 40);
  assert.equal(m.prose, 60);
});

test('measureFile skips messages with no text or tool_use blocks', () => {
  const file = tmpTranscript([
    assistantMsg({ output_tokens: 50 }, [])
  ]);
  const m = measureFile(file);
  assert.equal(m.messages, 1);
  assert.equal(m.prose, 0);
  assert.equal(m.work, 0);
});

test('measureFile closes a turn on a real user message and totals per-turn prose', () => {
  const file = tmpTranscript([
    { type: 'user', message: { content: 'do the thing' } },
    assistantMsg({ output_tokens: 30 }, [{ type: 'text', text: 'x'.repeat(20) }]),
    assistantMsg({ output_tokens: 20 }, [{ type: 'text', text: 'y'.repeat(20) }]),
    { type: 'user', message: { content: 'next task' } }
  ]);
  const m = measureFile(file);
  assert.equal(m.turns, 1);
  assert.deepEqual(m.perTurn, [50]);
});

test('measureFile saved estimate is narration plus the last block above the receipt cost', () => {
  const file = tmpTranscript([
    { type: 'user', message: { content: 'do the thing' } },
    assistantMsg({ output_tokens: 30 }, [{ type: 'text', text: 'x'.repeat(20) }]),
    assistantMsg({ output_tokens: RECEIPT_TOKENS + 15 }, [{ type: 'text', text: 'y'.repeat(20) }]),
    { type: 'user', message: { content: 'next task' } }
  ]);
  const m = measureFile(file);
  // narration = first block (30) fully saved; last block only saves what exceeds a receipt.
  assert.equal(m.saved, 30 + 15);
});

test('measureFile preserves savings from the last prose message when tools follow it', t => {
  const file = tmpTranscript([
    { type: 'user', message: { content: 'do the thing' } },
    assistantMsg({ output_tokens: RECEIPT_TOKENS + 15 }, [{ type: 'text', text: 'working' }]),
    assistantMsg({ output_tokens: 100 }, [{ type: 'tool_use', name: 'Read', input: {} }])
  ]);
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));

  const m = measureFile(file);
  assert.equal(m.turns, 1);
  assert.deepEqual(m.perTurn, [RECEIPT_TOKENS + 15]);
  assert.equal(m.saved, 15);
});

test('measureFile does not save anything when the final block is at or under receipt cost', () => {
  const file = tmpTranscript([
    { type: 'user', message: { content: 'do the thing' } },
    assistantMsg({ output_tokens: RECEIPT_TOKENS }, [{ type: 'text', text: 'x'.repeat(10) }]),
    { type: 'user', message: { content: 'next task' } }
  ]);
  const m = measureFile(file);
  assert.equal(m.saved, 0);
});
