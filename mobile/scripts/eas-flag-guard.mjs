// EAS build hook (`eas-build-post-install`). It runs on the build worker after hosted EAS variables and secrets are
// applied, so it sees the env Metro will inline. Only the private family-test build (TestFlight internal testers, never
// submitted for review) may turn on the trial features below. Any other EAS build with one on stops here (#258).
import { pathToFileURL } from 'node:url'

export const familyOnlyFlags = ['EXPO_PUBLIC_REEF_PAPER', 'EXPO_PUBLIC_REEF_CUTOUT', 'EXPO_PUBLIC_SIDE_FIT']
export const familyProfile = 'family-test'

/** The flags turned on in an EAS build that isn't allowed them. Empty outside EAS builds. */
export function blockedFlags(env) {
  if (env.EAS_BUILD !== 'true' && env.EAS_BUILD !== '1') return []
  if (env.EAS_BUILD_PROFILE === familyProfile) return []
  return familyOnlyFlags.filter((name) => env[name] === '1')
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const blocked = blockedFlags(process.env)
  if (blocked.length) {
    console.error(`EAS profile "${process.env.EAS_BUILD_PROFILE ?? '(none)'}" has ${blocked.join(', ')} on. ` +
      `Only the ${familyProfile} build may turn these on. Check eas.json and the hosted EAS variables.`)
    process.exit(1)
  }
  console.log(`Trial feature flags checked for EAS profile "${process.env.EAS_BUILD_PROFILE ?? '(none)'}".`)
}
