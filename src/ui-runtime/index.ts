// Entry for the card iframe runtime bundle (scripts/build-ui-runtime.mjs).
// Runs as a classic inline <script> at the end of the card document — DOM is
// parsed, so every existing pm-* element upgrades with its children intact.

import { installUiRuntime } from './runtime'

installUiRuntime()
