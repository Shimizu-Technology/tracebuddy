import type { InkCoverage } from './reefModel'

// The browser build does not expose the reef.
export const hasVisibleInk: InkCoverage = () => false
