#!/usr/bin/env bash
# The subetha CLI from a checkout, for this shell. Put the alias in your shell's profile to keep it.
git clone https://github.com/curtcox/subetha && cd subetha
pnpm install --frozen-lockfile && pnpm --dir sdk/js build
alias subetha="node $PWD/sdk/js/bin/subetha.js"
