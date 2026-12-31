import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const root = process.env.TS3WI_TEST_ROOT;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const S_IFIFO = 0o010000;

/** Minimaler ZIP-Schreiber (ohne Kompression), damit sich auch Einträge bauen lassen, die archiver verweigert. */
function writeZip(name, entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name: entryName, data = '', mode = S_IFREG | 0o644 } of entries) {
    const file = Buffer.from(entryName, 'utf8');
    const body = Buffer.from(data);
    const crc = zlib.crc32(body);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // Dateiname ist UTF-8
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(file.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // von Unix erstellt → Dateimodus in den oberen 16 Bit
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(file.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, file, body);
    centrals.push(central, file);
    offset += local.length + file.length + body.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  const out = path.join(root, name);
  fs.writeFileSync(out, Buffer.concat([...locals, dir, end]));
  return out;
}

const dirFor = (name) => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

describe('createZip', () => {
  it('round-trips files, directories and buffers', async () => {
    const { createZip, extractZip } = await import('../../server/lib/zip.js');
    const src = dirFor('c-src');
    fs.mkdirSync(path.join(src, 'sub', 'empty'), { recursive: true });
    const big = Buffer.alloc(3 * 1024 * 1024, 'TeamSpeak');
    fs.writeFileSync(path.join(src, 'sub', 'big ü.bin'), big);
    fs.writeFileSync(path.join(src, '.hidden'), 'dot');
    fs.writeFileSync(path.join(src, 'zero'), '');
    const warnings = [];
    const zip = path.join(root, 'c.zip');
    await createZip(zip, [
      { name: 'single.txt', file: path.join(src, '.hidden') },
      { name: 'files', dir: src },
      { name: 'info.json', data: '{"ü":1}' },
    ], { onWarning: (m) => warnings.push(m) });
    expect(warnings).toEqual([]);
    expect(fs.statSync(zip).size).toBeLessThan(100_000);
    const out = dirFor('c-out');
    expect(await extractZip(zip, out)).toEqual({ skipped: [] });
    expect(fs.readdirSync(out, { recursive: true }).map((p) => p.replaceAll('\\', '/')).sort()).toEqual(
      ['files', 'files/.hidden', 'files/sub', 'files/sub/big ü.bin', 'files/sub/empty', 'files/zero', 'info.json', 'single.txt'],
    );
    expect(fs.readFileSync(path.join(out, 'files', 'sub', 'big ü.bin')).equals(big)).toBe(true);
    expect(fs.readFileSync(path.join(out, 'info.json'), 'utf8')).toBe('{"ü":1}');
  });

  it.skipIf(process.platform === 'win32')('keeps file modes and reports links instead of storing them', async () => {
    const { createZip, extractZip } = await import('../../server/lib/zip.js');
    const src = dirFor('c-links');
    fs.writeFileSync(path.join(src, 'key'), 'secret', { mode: 0o600 });
    fs.symlinkSync('/etc/hostname', path.join(src, 'link'));
    const warnings = [];
    const zip = path.join(root, 'c-links.zip');
    await createZip(zip, [{ name: 'files', dir: src }], { onWarning: (m) => warnings.push(m) });
    expect(warnings).toEqual([expect.stringContaining('files/link')]);
    const out = dirFor('c-links-out');
    await extractZip(zip, out);
    expect(fs.readdirSync(path.join(out, 'files'))).toEqual(['key']);
    expect(fs.statSync(path.join(out, 'files', 'key')).mode & 0o777).toBe(0o600);
  });

  it('fails when a named file is missing or the target cannot be written', async () => {
    const { createZip } = await import('../../server/lib/zip.js');
    const file = path.join(root, 'exists.txt');
    fs.writeFileSync(file, 'x'.repeat(500_000));
    await expect(createZip(path.join(root, 'm.zip'), [{ name: 'a', file: path.join(root, 'missing') }])).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(createZip(path.join(root, 'no-such-dir', 'm.zip'), [{ name: 'a', file }, { name: 'b', file }])).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('extractZip', () => {
  it('extracts files and nested directories', async () => {
    const { extractZip } = await import('../../server/lib/zip.js');
    const out = dirFor('u-ok');
    const zip = writeZip('ok.zip', [
      { name: 'files/', mode: 0o040755 },
      { name: 'files/a/ü b.txt', data: 'hello' },
      { name: 'empty.txt' },
      { name: 'no-mode.txt', data: 'x', mode: 0 },
      { name: 'files\\win.txt', data: 'w' },
    ]);
    expect(await extractZip(zip, out)).toEqual({ skipped: [] });
    expect(fs.readFileSync(path.join(out, 'files', 'a', 'ü b.txt'), 'utf8')).toBe('hello');
    expect(fs.readFileSync(path.join(out, 'empty.txt'), 'utf8')).toBe('');
    expect(fs.readFileSync(path.join(out, 'no-mode.txt'), 'utf8')).toBe('x');
    expect(fs.readFileSync(path.join(out, 'files', 'win.txt'), 'utf8')).toBe('w');
  });

  it('skips symlinks and does not write through them', async () => {
    const { extractZip } = await import('../../server/lib/zip.js');
    const outside = dirFor('u-outside');
    const out = dirFor('u-link');
    const zip = writeZip('link.zip', [
      { name: 'files', data: outside, mode: S_IFLNK | 0o777 },
      { name: 'files/evil.txt', data: 'pwned' },
      { name: 'ts3server.ini', data: path.join(outside, 'secret'), mode: S_IFLNK | 0o777 },
      { name: 'pipe', mode: S_IFIFO | 0o644 },
    ]);
    expect(await extractZip(zip, out)).toEqual({ skipped: ['files', 'ts3server.ini', 'pipe'] });
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.lstatSync(path.join(out, 'files')).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(out, 'files', 'evil.txt'), 'utf8')).toBe('pwned');
    expect(fs.existsSync(path.join(out, 'ts3server.ini'))).toBe(false);
  });

  it.each(['../evil.txt', 'files/../../evil.txt', '/evil.txt', 'C:/evil.txt', '..\\evil.txt'])('rejects the path %s', async (name) => {
    const { extractZip } = await import('../../server/lib/zip.js');
    const out = path.join(dirFor('u-path'), 'inner');
    await expect(extractZip(writeZip('path.zip', [{ name, data: 'x' }]), out)).rejects.toThrow();
    expect(fs.existsSync(path.join(root, 'u-path', 'evil.txt'))).toBe(false);
  });

  it('rejects damaged archives', async () => {
    const { extractZip } = await import('../../server/lib/zip.js');
    const file = path.join(root, 'broken.zip');
    fs.writeFileSync(file, `PK${'x'.repeat(200)}`);
    await expect(extractZip(file, dirFor('u-broken'))).rejects.toThrow();
  });
});
