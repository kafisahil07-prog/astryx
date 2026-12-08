// Copyright (c) Meta Platforms, Inc. and affiliates.

/**
 * @file Direct tests for the shared-theme archive reader. `extractTgz` unpacks
 * a `.tgz` that `theme add` may have downloaded from anywhere, so every way an
 * archive entry could name a place outside its folder is checked here, along
 * with the long-name formats (ustar prefix, GNU `L`, pax `x`) that carry
 * those names, links and special files, and damaged archives.
 */

import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {gzipSync} from 'node:zlib';
import {extractTgz, isSharedThemeSource} from './_shared-source.mjs';

/**
 * One tar entry: a 512-byte header, then its body padded to 512 bytes.
 * @param {{name?: string, prefix?: string, type?: string, body?: string | Buffer, size?: string}} entry
 */
function entry({name = '', prefix = '', type = '0', body = '', size}) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(size ?? `${data.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write(type, 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  if (prefix) header.write(prefix, 345, 155);
  header.fill(' ', 148, 156);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([
    header,
    data,
    Buffer.alloc((512 - (data.length % 512)) % 512),
  ]);
}

/** A pax record: `<len> <key>=<value>\n`, where len counts itself. */
function paxRecord(key, value) {
  const rest = ` ${key}=${value}\n`;
  let len = rest.length + 1;
  while (`${len}${rest}`.length !== len) len++;
  return `${len}${rest}`;
}

/** @param {Buffer[]} entries */
function tgz(...entries) {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

/** Every file under `dir`, relative and with `/`, mapped to its contents. */
function tree(dir) {
  /** @type {Record<string, string>} */
  const out = {};
  const walk = (/** @type {string} */ at) => {
    for (const e of fs.readdirSync(at, {withFileTypes: true})) {
      const full = path.join(at, e.name);
      if (e.isDirectory()) walk(full);
      else
        out[path.relative(dir, full).split(path.sep).join('/')] =
          fs.readFileSync(full, 'utf8');
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

/** @type {string} */
let work;
/** @type {string} */
let dest;

beforeEach(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'astryx-extract-tgz-'));
  dest = path.join(work, 'out');
});

afterEach(() => {
  fs.rmSync(work, {recursive: true, force: true});
});

/** Everything in `work` outside `dest`: what an escape would have written. */
function outsideDest() {
  return Object.keys(tree(work)).filter(f => !f.startsWith('out/'));
}

describe('extractTgz: what it unpacks', () => {
  it('writes plain files and folders under dest', () => {
    extractTgz(
      tgz(
        entry({name: 'theme/', type: '5'}),
        entry({name: 'theme/a.txt', body: 'alpha'}),
        entry({name: 'theme/deep/b.txt', body: 'beta'}),
        entry({name: 'theme/empty/', type: '5'}),
      ),
      dest,
      'x.tgz',
    );
    expect(tree(dest)).toEqual({
      'theme/a.txt': 'alpha',
      'theme/deep/b.txt': 'beta',
    });
    expect(fs.statSync(path.join(dest, 'theme/empty')).isDirectory()).toBe(
      true,
    );
  });

  it('reads an entry whose type byte is NUL (old tar) as a plain file', () => {
    extractTgz(tgz(entry({name: 'a.txt', type: '\0', body: 'old'})), dest, 'x');
    expect(tree(dest)).toEqual({'a.txt': 'old'});
  });

  it('keeps a file body larger than one block intact', () => {
    const big = 'z'.repeat(1500);
    extractTgz(
      tgz(entry({name: 'big.txt', body: big}), entry({name: 'after.txt', body: 'ok'})),
      dest,
      'x',
    );
    expect(tree(dest)).toEqual({'big.txt': big, 'after.txt': 'ok'});
  });

  it('joins the ustar prefix field onto the name', () => {
    extractTgz(
      tgz(entry({prefix: 'pkg/theme', name: 'file.txt', body: 'p'})),
      dest,
      'x',
    );
    expect(tree(dest)).toEqual({'pkg/theme/file.txt': 'p'});
  });

  it('uses a GNU long name for the next entry only', () => {
    const long = `${'d'.repeat(120)}/long.txt`;
    extractTgz(
      tgz(
        entry({name: '././@LongLink', type: 'L', body: `${long}\0`}),
        entry({name: 'truncated', body: 'L'}),
        entry({name: 'short.txt', body: 'S'}),
      ),
      dest,
      'x',
    );
    expect(tree(dest)).toEqual({[long]: 'L', 'short.txt': 'S'});
  });

  it('uses a pax path for the next entry only, and skips global pax headers', () => {
    extractTgz(
      tgz(
        entry({name: 'pax_global', type: 'g', body: paxRecord('comment', 'hi')}),
        entry({
          name: 'PaxHeader',
          type: 'x',
          body: paxRecord('mtime', '1') + paxRecord('path', 'from/pax.txt'),
        }),
        entry({name: 'ignored', body: 'X'}),
        entry({name: 'plain.txt', body: 'P'}),
      ),
      dest,
      'x',
    );
    expect(tree(dest)).toEqual({'from/pax.txt': 'X', 'plain.txt': 'P'});
  });

  it('does not read a pax linkpath as the path', () => {
    extractTgz(
      tgz(
        entry({name: 'PaxHeader', type: 'x', body: paxRecord('linkpath', '../evil')}),
        entry({name: 'real.txt', body: 'R'}),
      ),
      dest,
      'x',
    );
    expect(tree(dest)).toEqual({'real.txt': 'R'});
  });

  it('stops at the first all-zero block', () => {
    const packed = gzipSync(
      Buffer.concat([
        entry({name: 'a.txt', body: 'A'}),
        Buffer.alloc(1024),
        entry({name: 'after-end.txt', body: 'B'}),
      ]),
    );
    extractTgz(packed, dest, 'x');
    expect(tree(dest)).toEqual({'a.txt': 'A'});
  });
});

describe('extractTgz: entries that would land outside dest', () => {
  it.each([
    ['a parent step', {name: '../escape.txt'}],
    ['a parent step after a folder', {name: 'theme/../../escape.txt'}],
    ['an absolute path', {name: path.join(os.tmpdir(), 'astryx-escape.txt')}],
    ['a Windows drive letter', {name: 'C:/escape.txt'}],
    ['a lower-case drive letter', {name: 'c:escape.txt'}],
    ['a parent step in the ustar prefix', {prefix: '..', name: 'escape.txt'}],
    ['a folder that is a parent step', {name: '../outside/', type: '5'}],
  ])('refuses %s', (_, fields) => {
    expect(() =>
      extractTgz(tgz(entry({body: 'x', ...fields})), dest, 'bad.tgz'),
    ).toThrow(/bad\.tgz is not a theme archive.*would land outside/);
    expect(outsideDest()).toEqual([]);
    expect(fs.existsSync(path.join(os.tmpdir(), 'astryx-escape.txt'))).toBe(
      false,
    );
  });

  it('refuses a parent step carried by a GNU long name', () => {
    expect(() =>
      extractTgz(
        tgz(
          entry({name: '././@LongLink', type: 'L', body: '../escape.txt\0'}),
          entry({name: 'innocent.txt', body: 'x'}),
        ),
        dest,
        'x',
      ),
    ).toThrow(/would land outside/);
    expect(outsideDest()).toEqual([]);
  });

  it('refuses a parent step carried by a pax path', () => {
    expect(() =>
      extractTgz(
        tgz(
          entry({name: 'PaxHeader', type: 'x', body: paxRecord('path', '../../escape.txt')}),
          entry({name: 'innocent.txt', body: 'x'}),
        ),
        dest,
        'x',
      ),
    ).toThrow(/would land outside/);
    expect(outsideDest()).toEqual([]);
  });

  it('refuses an entry with an empty name', () => {
    expect(() => extractTgz(tgz(entry({name: '', body: 'x'})), dest, 'x')).toThrow(
      /would land outside/,
    );
  });

  it('allows a name that only starts with two dots', () => {
    extractTgz(tgz(entry({name: '..hidden.txt', body: 'h'})), dest, 'x');
    expect(tree(dest)).toEqual({'..hidden.txt': 'h'});
  });
});

describe('extractTgz: links and special files', () => {
  it.each([
    ['a hard link', '1'],
    ['a symbolic link', '2'],
    ['a character device', '3'],
    ['a block device', '4'],
    ['a FIFO', '6'],
    ['a contiguous file', '7'],
    ['a GNU long link name', 'K'],
  ])('refuses %s', (_, type) => {
    expect(() =>
      extractTgz(tgz(entry({name: 'theme/thing', type})), dest, 'x'),
    ).toThrow(/theme\/thing is a link or a special file/);
    expect(fs.existsSync(path.join(dest, 'theme/thing'))).toBe(false);
  });
});

describe('extractTgz: damaged input', () => {
  it('refuses bytes that are not gzip', () => {
    expect(() => extractTgz(Buffer.from('plain text'), dest, 'x')).toThrow(
      /it is not gzip/,
    );
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('refuses an empty buffer', () => {
    expect(() => extractTgz(Buffer.alloc(0), dest, 'x')).toThrow(/not gzip/);
  });

  it('refuses gzip magic followed by garbage', () => {
    expect(() =>
      extractTgz(Buffer.from([0x1f, 0x8b, 1, 2, 3, 4]), dest, 'x'),
    ).toThrow(/it does not unpack/);
  });

  it('refuses an entry whose size field is not octal', () => {
    expect(() =>
      extractTgz(tgz(entry({name: 'a.txt', size: 'zzzzzzzzzzz\0'})), dest, 'x'),
    ).toThrow(/an entry has no size/);
  });

  it('writes nothing for an archive with only end blocks', () => {
    extractTgz(gzipSync(Buffer.alloc(1024)), dest, 'x');
    expect(tree(dest)).toEqual({});
  });

  it('writes what a truncated body holds without reading past the end', () => {
    // The header claims 1000 bytes but only 10 follow.
    const header = entry({name: 'cut.txt', body: 'z'.repeat(1000)}).subarray(
      0,
      512 + 10,
    );
    extractTgz(gzipSync(header), dest, 'x');
    expect(tree(dest)).toEqual({'cut.txt': 'z'.repeat(10)});
  });
});

describe('isSharedThemeSource', () => {
  it.each([
    'https://example.com/theme.tgz',
    'HTTP://example.com/theme.tgz',
    'theme.tgz',
    'theme.TAR.GZ',
    './themes/ocean',
    'themes/ocean',
    'themes\\ocean',
    '.',
    '..',
    '.hidden',
  ])('reads %s as a shared theme', arg => {
    expect(isSharedThemeSource(arg)).toBe(true);
  });

  it.each(['ocean', 'ocean-blue', 'tgz', 'ftp:x'])(
    'reads %s as a slug',
    arg => {
      expect(isSharedThemeSource(arg)).toBe(false);
    },
  );
});
