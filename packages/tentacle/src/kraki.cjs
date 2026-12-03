#!/usr/bin/env node
// The `kraki` command of the npm package (package.json "bin").
//
// Plain ES5 on purpose: any Node must be able to parse this file, so an old
// one says which Node Kraki needs instead of crashing on the first modern
// syntax in the real CLI. Ubuntu 24.04 and Debian 12 ship Node 18, where every
// command died with "SyntaxError: Unexpected token 'with'".
'use strict';

// Same range as "engines" in package.json (a test keeps them equal): the
// oldest Node the dependencies support (@github/copilot-sdk ^20.19.0 ||
// >=22.12.0, @inquirer/prompts ^20.12.0 || >=22.13.0).
var SUPPORTED_NODE = '^20.19.0 || >=22.13.0';

function supportedNode(version) {
  var parts = String(version).replace(/^v/, '').split('.');
  var major = parseInt(parts[0], 10) || 0;
  var minor = parseInt(parts[1], 10) || 0;
  if (major === 20) return minor >= 19;
  if (major === 22) return minor >= 13;
  return major > 22;
}

function unsupportedNodeMessage(version, execPath) {
  return '\n'
    + '  Kraki needs Node.js 22.13 or newer (or 20.19+). This is Node.js ' + version + ' (' + execPath + ').\n'
    + '  Install the current LTS from https://nodejs.org (or with nvm), then run again:\n'
    + '    npm install -g @kraki/tentacle\n\n';
}

function startCli() {
  var path = require('path');
  var url = require('url');
  var cli = path.join(__dirname, 'cli.js');
  // Kraki finds its package and relaunches itself (daemon, updates, Windows
  // login entry) from argv[1]: keep that the real CLI, as before this file.
  process.argv[1] = cli;
  // import() inside a string: a Node too old for it still parses this file.
  var importModule = new Function('specifier', 'return import(specifier)');
  importModule(url.pathToFileURL(cli).href).catch(function (err) {
    console.error(err);
    process.exitCode = 1;
  });
}

if (require.main === module) {
  if (!supportedNode(process.versions.node)) {
    process.stderr.write(unsupportedNodeMessage(process.versions.node, process.execPath));
    process.exit(1);
  }
  startCli();
}

module.exports = { SUPPORTED_NODE: SUPPORTED_NODE, supportedNode: supportedNode, unsupportedNodeMessage: unsupportedNodeMessage };
