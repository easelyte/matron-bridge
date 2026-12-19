#!/usr/bin/env node
// What fills a bridge's heap, from a .heapsnapshot file, without printing
// what is in it.
//
//   node scripts/heap-snapshot-summary.mjs <file.heapsnapshot> [--top N]
//
// Prints the total size and count of every kind of object, largest first:
// objects by constructor name, functions by function name, and strings,
// arrays and the rest only by kind. String contents are never printed: a
// heap holds tokens and conversation text. Compare two summaries taken
// hours apart to see which kind grew.
//
// A snapshot is often too large to load as one JSON document, so this reads
// it as a stream and keeps only counters, plus the names it will print.
// Snapshots come from `kill -USR2 <bridge pid>` (see lib/heap-snapshot.js).
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Node kinds whose name is a code identifier (constructor or function name)
// and so safe to print. Every other kind is summed under its kind alone;
// that includes regexps, whose name is their pattern, which can be built
// from runtime text.
const NAMED_KINDS = new Set(['object', 'closure', 'native']);

export async function summarizeHeapSnapshot(file, { chunkSize = 1 << 20 } = {}) {
  const stream = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: chunkSize });
  let mode = 'header';
  let header = '';
  let meta = null;
  let fieldCount = 0;
  let typeIdx = 0;
  let nameIdx = 0;
  let sizeIdx = 0;
  let kinds = [];
  let field = 0;
  let num = '';
  let cur = { type: 0, name: 0, size: 0 };
  const byKey = new Map(); // "kind\0nameIndex" or "kind" -> { kind, nameIndex, size, count }
  const wanted = new Map(); // string index -> name (filled in the strings pass)
  let totalSize = 0;
  let totalCount = 0;
  // strings pass
  let skip = '';
  let strIndex = 0;
  let inStr = false;
  let esc = false;
  let tok = '';

  const finishNode = () => {
    const kind = kinds[cur.type] ?? String(cur.type);
    const named = NAMED_KINDS.has(kind);
    const key = named ? `${kind}\0${cur.name}` : kind;
    let agg = byKey.get(key);
    if (!agg) {
      agg = { kind, nameIndex: named ? cur.name : null, size: 0, count: 0 };
      byKey.set(key, agg);
      if (named) wanted.set(cur.name, null);
    }
    agg.size += cur.size;
    agg.count++;
    totalSize += cur.size;
    totalCount++;
  };

  // Feeds text to whichever part of the file is being read; a part that
  // ends mid-chunk hands the rest of the chunk to the next part.
  function feed(text) {
    while (text.length) {
      if (mode === 'header') {
        header += text;
        const at = header.indexOf('"nodes":[');
        if (at < 0) {
          if (header.length > 16 * 1024 * 1024) throw new Error('no "nodes" array near the start: not a V8 heap snapshot');
          return;
        }
        const head = header.slice(0, at).replace(/,\s*$/, '');
        meta = JSON.parse(`${head}}`).snapshot.meta;
        fieldCount = meta.node_fields.length;
        typeIdx = meta.node_fields.indexOf('type');
        nameIdx = meta.node_fields.indexOf('name');
        sizeIdx = meta.node_fields.indexOf('self_size');
        kinds = meta.node_types[typeIdx];
        text = header.slice(at + '"nodes":['.length);
        header = '';
        mode = 'nodes';
      } else if (mode === 'nodes') {
        const j = consumeNodes(text);
        text = text.slice(j);
      } else if (mode === 'skip') {
        skip += text;
        const at = skip.indexOf('"strings":[');
        if (at < 0) {
          // Keep only a tail long enough to hold a marker split across chunks.
          if (skip.length > 64) skip = skip.slice(-64);
          return;
        }
        text = skip.slice(at + '"strings":['.length);
        skip = '';
        mode = 'strings';
      } else if (mode === 'strings') {
        const j = consumeStrings(text);
        text = text.slice(j);
      } else {
        return;
      }
    }
  }

  for await (const chunk of stream) {
    feed(chunk);
    if (mode === 'done') break;
  }
  stream.destroy();

  // Returns how much of `text` it used: all of it, or up to the end of the
  // nodes array.
  function consumeNodes(text) {
    for (let j = 0; j < text.length; j++) {
      const c = text.charCodeAt(j);
      if (c >= 48 && c <= 57) { num += text[j]; continue; }
      if (num !== '') {
        const v = Number(num);
        num = '';
        if (field === typeIdx) cur.type = v;
        else if (field === nameIdx) cur.name = v;
        else if (field === sizeIdx) cur.size = v;
        field++;
        if (field === fieldCount) { finishNode(); field = 0; cur = { type: 0, name: 0, size: 0 }; }
      }
      if (c === 93) { // ] ends the nodes array
        if (field !== 0) throw new Error('the nodes array ends mid-record: not a complete V8 heap snapshot');
        mode = 'skip';
        return j + 1;
      }
    }
    return text.length;
  }

  function consumeStrings(text) {
    let j = 0;
    for (; j < text.length; j++) {
      const ch = text[j];
      if (inStr) {
        if (esc) { esc = false; if (wanted.has(strIndex)) tok += ch; continue; }
        if (ch === '\\') { esc = true; if (wanted.has(strIndex)) tok += ch; continue; }
        if (ch === '"') {
          inStr = false;
          if (wanted.has(strIndex)) {
            try { wanted.set(strIndex, JSON.parse(`"${tok}"`)); } catch { wanted.set(strIndex, '(unreadable name)'); }
          }
          tok = '';
          strIndex++;
          continue;
        }
        if (wanted.has(strIndex)) tok += ch;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === ']') { mode = 'done'; return text.length; }
    }
    return j;
  }

  if (!meta) throw new Error('not a V8 heap snapshot');
  // A write that failed part way leaves a file that ends inside the nodes
  // or strings array: partial totals would read as a real summary.
  if (mode !== 'done') throw new Error('the file ends before the snapshot does: not a complete V8 heap snapshot');
  const rows = [...byKey.values()].map((a) => ({
    label: a.nameIndex === null ? `(${a.kind})` : `${wanted.get(a.nameIndex) || '(anonymous)'} [${a.kind}]`,
    size: a.size,
    count: a.count,
  }));
  rows.sort((a, b) => b.size - a.size);
  return { totalSize, totalCount, rows };
}

function fmtMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function main(argv) {
  const file = argv.find((a) => !a.startsWith('--'));
  const topAt = argv.indexOf('--top');
  const top = topAt >= 0 ? Math.max(1, Number(argv[topAt + 1]) || 40) : 40;
  if (!file) {
    console.error('usage: node scripts/heap-snapshot-summary.mjs <file.heapsnapshot> [--top N]');
    process.exit(2);
  }
  const { totalSize, totalCount, rows } = await summarizeHeapSnapshot(file);
  console.log(`${fmtMb(totalSize)} in ${totalCount} objects`);
  for (const r of rows.slice(0, top)) {
    console.log(`${fmtMb(r.size).padStart(10)}  ${String(r.count).padStart(9)}  ${r.label}`);
  }
}

// Run directly (not imported by a test)? Compared as real paths, so a
// symlink, a space or a Windows path still counts.
function runDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (runDirectly()) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
}
