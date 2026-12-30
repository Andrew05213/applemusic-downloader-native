'use strict';

const fs = require('node:fs');

const PE_MACHINE = Object.freeze({ x86: 0x14c, amd64: 0x8664, arm64: 0xaa64 });

function readAt(descriptor, offset, length, size) {
  if (offset < 0 || length < 1 || offset > size - length) throw new Error('native_pe_invalid');
  const buffer = Buffer.alloc(length);
  const count = fs.readSync(descriptor, buffer, 0, length, offset);
  if (count !== length) throw new Error('native_pe_invalid');
  return buffer;
}

// Read only the fixed DOS/PE headers. This is used to prevent an x64 binary
// from being staged into an arm64 package (or the reverse) on a cross-build host.
function peMachine(file) {
  let descriptor;
  try {
    descriptor = fs.openSync(file, 'r');
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size < 64) throw new Error('native_pe_invalid');
    const dos = readAt(descriptor, 0, 64, stat.size);
    if (dos[0] !== 0x4d || dos[1] !== 0x5a) throw new Error('native_pe_invalid');
    const offset = dos.readUInt32LE(0x3c);
    const header = readAt(descriptor, offset, 6, stat.size);
    if (header[0] !== 0x50 || header[1] !== 0x45 || header[2] !== 0 || header[3] !== 0) throw new Error('native_pe_invalid');
    return header.readUInt16LE(4);
  } catch (error) {
    if (error && error.message === 'native_pe_invalid') throw error;
    throw new Error('native_pe_invalid');
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function expectedMachine(arch) {
  const normalized = String(arch || '').toLowerCase();
  if (normalized === 'amd64' || normalized === 'x64') return PE_MACHINE.amd64;
  if (normalized === 'arm64' || normalized === 'aarch64') return PE_MACHINE.arm64;
  throw new Error('native_arch_unsupported');
}

function verifyPeMachine(file, arch) {
  if (peMachine(file) !== expectedMachine(arch)) throw new Error('native_pe_arch_mismatch');
  return true;
}

module.exports = { PE_MACHINE, peMachine, verifyPeMachine, expectedMachine };
