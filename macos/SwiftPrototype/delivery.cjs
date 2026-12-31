// A public Actions run must never expose a usable test installer.
// The recipient's private key is generated and retained on the local machine.
'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const [mode, key, source, output, expected] = process.argv.slice(2);
const magic = Buffer.from('AMDL-ID1');
const write = (path, data) => fs.writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
const options = { padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' };
if (mode === 'recipient') {
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  write(key, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  process.stdout.write(pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') + '\n');
} else if (mode === 'seal') {
  const recipient = crypto.createPublicKey({ key: Buffer.from(key, 'base64'), type: 'spki', format: 'der' });
  assert.equal(recipient.asymmetricKeyDetails.modulusLength, 3072);
  const secret = crypto.randomBytes(32);
  const wrapped = crypto.publicEncrypt({ ...options, key: recipient }, secret);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secret, nonce);
  const header = Buffer.concat([magic, wrapped, nonce]);
  cipher.setAAD(header);
  write(output, Buffer.concat([header, cipher.update(fs.readFileSync(source)), cipher.final(), cipher.getAuthTag()]));
} else if (mode === 'open') {
  const data = fs.readFileSync(source);
  assert(data.subarray(0, 8).equals(magic));
  const secret = crypto.privateDecrypt({ ...options, key: fs.readFileSync(key) }, data.subarray(8,392));
  const decipher = crypto.createDecipheriv('aes-256-gcm', secret, data.subarray(392,404));
  decipher.setAAD(data.subarray(0,404));
  decipher.setAuthTag(data.subarray(-16));
  const plain = Buffer.concat([decipher.update(data.subarray(404,-16)), decipher.final()]);
  assert.equal(crypto.createHash('sha256').update(plain).digest('hex'), expected);
  write(output, plain);
} else throw Error('Expected recipient, seal or open');
