// The env a build actually gets, the way EAS resolves it (eas-json's build resolver): the whole `extends` chain is
// merged base first, top-level `env` and each platform's `env` separately, and then the selected platform's merged
// `env` is laid over the merged top-level `env`. So a parent's `ios.env` beats a child's top-level `env`. Checks use
// this so a flag set by inheritance or only for one platform can't slip past them.
import { readFileSync } from 'node:fs'

type Profile = { extends?: string; env?: Record<string, string>; ios?: { env?: Record<string, string> }; android?: { env?: Record<string, string> } }
export type Platform = 'ios' | 'android'

export function readBuilds(): Record<string, Profile> {
  return JSON.parse(readFileSync(new URL('../mobile/eas.json', import.meta.url), 'utf8')).build
}

export function profileChain(builds: Record<string, Profile>, name: string): string[] {
  const chain: string[] = []
  for (let at: string | undefined = name; at !== undefined; at = builds[at]?.extends) {
    if (chain.includes(at) || !builds[at]) throw new Error(`eas.json: bad extends chain at ${at}`)
    chain.unshift(at)
  }
  return chain
}

export function effectiveEnv(builds: Record<string, Profile>, name: string, platform: Platform): Record<string, string> {
  const top: Record<string, string> = {}
  const onPlatform: Record<string, string> = {}
  for (const at of profileChain(builds, name)) {
    Object.assign(top, builds[at].env)
    Object.assign(onPlatform, builds[at][platform]?.env)
  }
  return { ...top, ...onPlatform }
}

export const platforms: Platform[] = ['ios', 'android']
