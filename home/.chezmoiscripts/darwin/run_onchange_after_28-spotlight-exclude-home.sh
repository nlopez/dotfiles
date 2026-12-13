#!/bin/bash

# Adds ~ to Spotlight's Search Privacy list, so Spotlight, Finder search, and
# mdfind skip everything under it (apps in ~/Applications included). macOS
# exposes the list only in System Settings; this calls the private CoreServices
# functions that System Settings uses, which need no root and apply at once.

set -eufo pipefail

/usr/bin/osascript -l JavaScript - "$HOME" <<'EOF'
ObjC.import('CoreServices');
ObjC.bindFunction('_MDCopyExclusionList', ['id', []]);
ObjC.bindFunction('_MDSetExclusion', ['int', ['id', 'unsigned char']]);

function run([path]) {
  const list = ObjC.deepUnwrap($._MDCopyExclusionList());
  if (!Array.isArray(list)) throw new Error('cannot read the Spotlight exclusion list');
  if (list.includes(path)) return;
  const status = $._MDSetExclusion($(path), 1);
  if (status !== 0) throw new Error(`_MDSetExclusion(${path}) returned ${status}`);
  return `spotlight: excluded ${path}`;
}
EOF
