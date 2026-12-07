#!/usr/bin/env node
/**
 * Minimal PE import-table reader (no native deps). Used by publish.mjs to decide
 * whether a bundled native binary needs the app-local Visual C++ runtime DLLs.
 * Usage (CLI): node tools/pe-imports.mjs <file.exe|file.node> ...
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const VC_RUNTIME_DLLS = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll'];

function rvaToOffset(sections, rva) {
  for (const s of sections) {
    const size = Math.max(s.virtualSize, s.rawSize);
    if (rva >= s.virtualAddress && rva < s.virtualAddress + size) {
      return rva - s.virtualAddress + s.rawPointer;
    }
  }
  return -1;
}

function readCString(buf, off) {
  let end = off;
  while (end < buf.length && buf[end] !== 0) end += 1;
  return buf.toString('latin1', off, end);
}

/** @returns {{ machine: number, imports: string[] }} lower-cased DLL names */
export function readPeImports(file) {
  const buf = readFileSync(file);
  if (buf.length < 0x40 || buf.toString('latin1', 0, 2) !== 'MZ') throw new Error(`not a PE file: ${file}`);
  const peOff = buf.readUInt32LE(0x3c);
  if (buf.toString('latin1', peOff, peOff + 4) !== 'PE\0\0') throw new Error(`PE signature missing: ${file}`);
  const machine = buf.readUInt16LE(peOff + 4);
  const sectionCount = buf.readUInt16LE(peOff + 6);
  const optSize = buf.readUInt16LE(peOff + 20);
  const opt = peOff + 24;
  const magic = buf.readUInt16LE(opt);
  const dataDirOff = opt + (magic === 0x20b ? 112 : 96);
  const importRva = buf.readUInt32LE(dataDirOff + 8);
  const sections = [];
  const secTable = opt + optSize;
  for (let i = 0; i < sectionCount; i += 1) {
    const s = secTable + i * 40;
    sections.push({
      virtualSize: buf.readUInt32LE(s + 8),
      virtualAddress: buf.readUInt32LE(s + 12),
      rawSize: buf.readUInt32LE(s + 16),
      rawPointer: buf.readUInt32LE(s + 20),
    });
  }
  const imports = [];
  if (importRva) {
    let desc = rvaToOffset(sections, importRva);
    while (desc > 0 && desc + 20 <= buf.length) {
      const nameRva = buf.readUInt32LE(desc + 12);
      const firstThunk = buf.readUInt32LE(desc + 16);
      if (!nameRva && !firstThunk) break;
      const nameOff = rvaToOffset(sections, nameRva);
      if (nameOff > 0) imports.push(readCString(buf, nameOff).toLowerCase());
      desc += 20;
    }
  }
  return { machine, imports };
}

export function vcRuntimeImports(file) {
  return readPeImports(file).imports.filter((name) => VC_RUNTIME_DLLS.includes(name));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const file of process.argv.slice(2)) {
    const { machine, imports } = readPeImports(file);
    console.log(`${file}\n  machine=0x${machine.toString(16)}\n  imports=${imports.join(', ')}\n  vc_runtime=${vcRuntimeImports(file).join(', ') || '(none)'}`);
  }
}
