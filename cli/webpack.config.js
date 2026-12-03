//@ts-check

'use strict';

const path = require('path');
const webpack = require(`webpack`);
const fs = require(`fs`);
const { SERVER_FILE_PREFIX, VERSION } = require(`@ibm/mapepire-js`);
const CopyWebpackPlugin = require('copy-webpack-plugin');
const ForkTsCheckerWebpackPlugin = require('fork-ts-checker-webpack-plugin');

//@ts-check
/** @typedef {import('webpack').Configuration} WebpackConfig **/

/// ====================
// Move required binaries to dist folder
/// ====================

const dist = path.resolve(__dirname, `dist`);

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });
const files = [
  { name: `${SERVER_FILE_PREFIX}${VERSION}.jar`, relative: `node_modules/@ibm/mapepire-js/dist/${SERVER_FILE_PREFIX}${VERSION}.jar` }
];

for (const file of files) {
  const src = path.resolve(__dirname, file.relative);
  const dest = path.resolve(dist, file.name);

  console.log(`Copying ${src} to ${dest}`);
  if (fs.existsSync(src)) {
    // Overwrites by default
    fs.copyFileSync(src, dest);
  }
  else {
    throw `File ${src} not found for copy!`
  }
}

/// ====================
// Webpack configuration
/// ====================

/** @type WebpackConfig */
const extensionConfig = {
  target: 'node', // VS Code extensions run in a Node.js-context 📖 -> https://webpack.js.org/configuration/node/
  mode: 'none', // this leaves the source code as close as possible to the original (when packaging we set this to 'production')
  node: {
    __dirname: false // leave the __dirname-behaviour intact
  },
  context: path.join(__dirname),
  resolve: {
    // support reading TypeScript and JavaScript files, 📖 -> https://github.com/TypeStrong/ts-loader
    extensions: ['.ts', '.js'],
    symlinks: false
  },
  module: {
    rules: [
      { test: /\.([cm]?ts|tsx)$/, loader: "ts-loader", options: { allowTsInNodeModules: true } }
    ]
  },
  entry: {
    extension: `./src/index.ts`,
  },
  output: {
    // the bundle is stored in the 'dist' folder (check package.json), 📖 -> https://webpack.js.org/configuration/output/
    path: path.resolve(__dirname, 'dist'),
    filename: path.join(`index.js`),
    libraryTarget: 'commonjs2'
  },
  devtool: `source-map`,
  plugins: [
    new webpack.BannerPlugin({ banner: `#! /usr/bin/env node`, raw: true }),
    new webpack.IgnorePlugin({ resourceRegExp: /(cpu-features|sshcrypto\.node|@aws-sdk\/client-s3)/u }),
    new ForkTsCheckerWebpackPlugin({
      typescript: {
        diagnosticOptions: {
          semantic: true,
          syntactic: true
        }
      },
      issue: {
        exclude: [
          { file: '**/node_modules/**' },
          { file: '../api/node_modules/**' }
        ]
      }
    })
  ]
};
module.exports = [extensionConfig];