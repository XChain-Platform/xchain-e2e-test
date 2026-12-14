#!/usr/bin/env node
'use strict'

process.stdout.write(process.env.SUITE_MAP_STUB_STDOUT || '')
process.exit(Number(process.env.SUITE_MAP_STUB_STATUS || 0))
