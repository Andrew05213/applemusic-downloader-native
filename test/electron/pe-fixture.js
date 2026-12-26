'use strict';
const {PE_MACHINE} = require('../../electron/native-pe');

function pe(machine = PE_MACHINE.amd64) {
  const header = Buffer.alloc(256);
  header.write('MZ', 0, 'ascii');
  header.writeUInt32LE(0x80, 0x3c);
  header.write('PE\0\0', 0x80, 'binary');
  header.writeUInt16LE(machine, 0x84);
  return header;
}

module.exports = {pe, PE_MACHINE};
