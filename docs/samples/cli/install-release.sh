#!/usr/bin/env bash
# The subetha CLI and SDK from a release, checked before it is installed.
set -euo pipefail

release=https://github.com/curtcox/subetha/releases/download/v0.3.0
curl -fsSLO "$release/subetha-sdk-0.1.0.tgz"
curl -fsSL "$release/SHA256SUMS.txt" | grep ' subetha-sdk-0.1.0.tgz$' | shasum -a 256 -c -
npm install --global --ignore-scripts ./subetha-sdk-0.1.0.tgz
