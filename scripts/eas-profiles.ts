// The env a build actually gets, the way EAS resolves it: each profile in an `extends` chain, base first,
// then its own `env`, then its platform `env` (`ios.env` or `android.env`). Checks use this so a flag set by
// inheritance or only for one platform can't slip past them.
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
  const env: Record<string, string> = {}
  for (const at of profileChain(builds, name)) Object.assign(env, builds[at].env, builds[at][platform]?.env)
  return env
}

export const platforms: Platform[] = ['ios', 'android']
