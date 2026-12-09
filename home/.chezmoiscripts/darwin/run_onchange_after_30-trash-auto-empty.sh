#!/bin/bash

# Agents trash instead of rm (agent-guard), so have Finder delete what has sat
# in the Trash for 30 days.

set -eufo pipefail

defaults write com.apple.finder FXRemoveOldTrashItems -bool true
