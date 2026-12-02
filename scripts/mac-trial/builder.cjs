'use strict';

const path = require('node:path');
const { files, extraResources, electronVersion, productName } = require('../../electron-builder.native.cjs');
const output = path.resolve('.artifacts/mac-trial/app');
module.exports = {
  extends: null,
  appId: 'io.github.andrew05213.applemusicdownloader.mactrial',
  productName, electronVersion, files,
  electronDist: path.resolve('node_modules/electron/dist'),
  directories: { output },
  asar: true,
  npmRebuild: false,
  publish: null,
  extraResources: [
    { from: '.artifacts/mac-trial/resources', to: '.' },
    ...extraResources.filter(item => !['bin', 'native-runtime', 'native-package.json'].includes(item.to)),
  ],
  mac: {
    target: ['dir'],
    identity: '-',
    notarize: false,
    hardenedRuntime: false,
    icon: '.artifacts/mac-trial/app.icns',
    minimumSystemVersion: '15.0',
    // These helper executables were signed before generating the runtime manifest.
    signIgnore: ['Contents/Resources/(bin|native-runtime)/'],
  },
};
