const path = require('path')
const { getDefaultConfig } = require('expo/metro-config')

const projectRoot = __dirname
const workspaceRoot = path.resolve(projectRoot, '..')
const config = getDefaultConfig(projectRoot)

config.watchFolders = [workspaceRoot]
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
]

// Security pin for GHSA-qr28-fpjm-wq7f: package.json overrides query-string's decode-uri-component to 0.5.1.
// Router's query-string 7 expects a callable CommonJS export, and the fixed decoder is ESM, so alias it here.
// Keep the override and this alias together. Jest or Node consumers of query-string would need the same alias.
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === 'decode-uri-component' && context.originModulePath.includes(`${path.sep}query-string${path.sep}`)) {
    return { type: 'sourceFile', filePath: path.join(projectRoot, 'shims', 'queryStringDecoder.js') }
  }
  return context.resolveRequest(context, moduleName, platform)
}

// Metro's transform cache doesn't key on the EXPO_PUBLIC_ values babel-preset-expo inlines, and Expo keeps the cache
// in CI. A bundle built after another profile on the same machine could then keep that profile's flags (#258: the
// family-test trials reaching a production bundle). Keying the cache on every EXPO_PUBLIC_ value, after Expo has loaded
// .env, makes a change of flags a cache miss.
// JSON keeps names and values apart, so two different environments can't serialize to the same key.
const publicEnv = JSON.stringify(Object.keys(process.env).filter((name) => name.startsWith('EXPO_PUBLIC_')).sort()
  .map((name) => [name, process.env[name]]))
config.cacheVersion = JSON.stringify([config.cacheVersion ?? '', publicEnv])

module.exports = config
