// EAS build hook (`eas-build-post-install`). It runs on the build worker after hosted EAS variables and secrets are
// applied. Only the private family-test build (TestFlight internal testers, never submitted for review) may turn on the
// trial features below. Every other EAS build must have each one set to exactly "0": a set variable also wins over an
// uploaded .env file, which Metro would otherwise read when it bundles. Anything else stops the build here (#258).
import { pathToFileURL } from 'node:url'

export const familyOnlyFlags = ['EXPO_PUBLIC_REEF_PAPER', 'EXPO_PUBLIC_REEF_CUTOUT', 'EXPO_PUBLIC_SIDE_FIT']
export const familyProfile = 'family-test'

/** The flags an EAS build that isn't the family build hasn't pinned to "0". Empty outside EAS builds. */
export function blockedFlags(env) {
  if (env.EAS_BUILD !== 'true' && env.EAS_BUILD !== '1') return []
  if (env.EAS_BUILD_PROFILE === familyProfile) return []
  return familyOnlyFlags.filter((name) => env[name] !== '0')
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const blocked = blockedFlags(process.env)
  if (blocked.length) {
    console.error(`EAS profile "${process.env.EAS_BUILD_PROFILE ?? '(none)'}" doesn't pin ${blocked.join(', ')} to "0". ` +
      `Only the ${familyProfile} build may turn these on; every other profile sets each to "0" in eas.json. ` +
      `Check eas.json and the hosted EAS variables.`)
    process.exit(1)
  }
  console.log(`Trial feature flags checked for EAS profile "${process.env.EAS_BUILD_PROFILE ?? '(none)'}".`)
}
