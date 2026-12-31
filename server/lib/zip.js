import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { finished, pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import yazl from 'yazl';

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;

/** Fügt eine Datei hinzu und wartet, bis sie gelesen ist – so ist immer nur eine Datei gleichzeitig offen. */
async function addFile(zip, file, name, onOpen) {
  const fh = await fsp.open(file, 'r');
  let stream;
  try {
    const st = await fh.stat();
    stream = fh.createReadStream();
    onOpen(stream);
    // Ohne Größenangabe: Logdateien dürfen während des Lesens wachsen
    zip.addReadStream(stream, name, { mtime: st.mtime, mode: st.mode });
  } catch (e) {
    await fh.close();
    throw e;
  }
  await finished(stream);
}

async function addDirectory(zip, dir, name, { onWarning, onOpen }) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const d of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const file = path.join(dir, d.name);
    const entryName = `${name}/${d.name}`;
    try {
      if (d.isDirectory()) {
        const st = await fsp.stat(file);
        zip.addEmptyDirectory(entryName, { mtime: st.mtime, mode: st.mode });
        await addDirectory(zip, file, entryName, { onWarning, onOpen });
      } else if (d.isFile()) {
        await addFile(zip, file, entryName, onOpen);
      } else {
        onWarning(`skipped (link or special file): ${entryName}`);
      }
    } catch (e) {
      // Der laufende Server kann Dateien jederzeit löschen; alles andere macht das Backup unvollständig → Fehler
      if (e.code !== 'ENOENT') throw e;
      onWarning(e.message);
    }
  }
}

/**
 * Schreibt ein ZIP-Archiv. Quellen in der gewünschten Reihenfolge:
 *   { name, file }  einzelne Datei · { name, dir }  Verzeichnis samt Inhalt · { name, data }  Text oder Buffer
 * Links und Sonderdateien in Verzeichnissen sowie zwischenzeitlich gelöschte Dateien werden über `onWarning` gemeldet.
 */
export async function createZip(target, sources, { onWarning = () => {} } = {}) {
  const zip = new yazl.ZipFile();
  let current = null;
  const onOpen = (stream) => { current = stream; };
  const failed = new Promise((_, reject) => { zip.on('error', reject); });
  const written = pipeline(zip.outputStream, fs.createWriteStream(target));
  const work = (async () => {
    for (const { name, file, dir, data } of sources) {
      if (file) await addFile(zip, file, name, onOpen);
      else if (dir) await addDirectory(zip, dir, name, { onWarning, onOpen });
      else zip.addBuffer(Buffer.from(data), name);
    }
    zip.end();
    await written;
  })();
  // Bei einem Schreibfehler (z. B. Platte voll) liest niemand mehr weiter – `work` würde dann ewig warten
  for (const p of [failed, written, work]) p.catch(() => {});
  try {
    await Promise.race([work, failed, written]);
  } catch (e) {
    current?.destroy();
    zip.outputStream.destroy();
    await written.catch(() => {});
    throw e;
  }
}

function openZip(file) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false }, (err, zip) => (err ? reject(err) : resolve(zip)));
  });
}

function openEntry(zip, entry) {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => (err ? reject(err) : resolve(stream)));
  });
}

async function writeEntry(zip, entry, root) {
  const target = path.resolve(root, entry.fileName);
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`invalid path in archive: ${entry.fileName}`);

  const mode = entry.externalFileAttributes >>> 16;
  const type = mode & S_IFMT;
  const isDir = type === S_IFDIR || entry.fileName.endsWith('/');
  if (!isDir && type !== 0 && type !== S_IFREG) return false;

  if (isDir) {
    // Für uns selbst immer betretbar, sonst scheitern die folgenden Einträge
    await fsp.mkdir(target, { recursive: true, mode: ((mode & 0o777) || 0o755) | 0o700 });
    return true;
  }
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await pipeline(await openEntry(zip, entry), fs.createWriteStream(target, { mode: (mode & 0o777) || 0o644 }));
  return true;
}

/**
 * Entpackt ein ZIP-Archiv nach `dir`. Backups können hochgeladen werden, der Inhalt gilt daher als nicht vertrauenswürdig:
 * - Es entstehen nur echte Dateien und Verzeichnisse. Symlinks und Sonderdateien werden übersprungen und gemeldet,
 *   sonst könnten Einträge über einen Link außerhalb von `dir` schreiben oder fremde Dateien ins Ergebnis holen.
 * - Absolute Pfade und `..` lehnt yauzl ab (Backslashes werden vorher zu `/`); der Zielpfad wird zusätzlich geprüft.
 *
 * `dir` muss ein eigenes Verzeichnis ohne vorhandene Links sein (z. B. aus mkdtemp).
 *
 * @returns {Promise<{ skipped: string[] }>} Namen der übersprungenen Links und Sonderdateien
 */
export async function extractZip(file, dir) {
  await fsp.mkdir(dir, { recursive: true });
  const root = await fsp.realpath(dir);
  const zip = await openZip(file);
  const skipped = [];
  try {
    await new Promise((resolve, reject) => {
      zip.on('error', reject);
      zip.on('end', resolve);
      zip.on('entry', (entry) => {
        writeEntry(zip, entry, root)
          .then((written) => {
            if (!written) skipped.push(entry.fileName);
            zip.readEntry();
          })
          .catch(reject);
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  return { skipped };
}
