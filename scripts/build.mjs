// Builds all four loop-doctor packages: tsc emits lib/*.js + lib/*.d.ts.
import { execSync } from 'node:child_process'

const pkgs = ['detector', 'advisor', 'apply', 'tool-diagnose']
for (const pkg of pkgs) {
  const dir = `packages/loop-doctor/${pkg}`
  console.log(`build ${pkg}...`)
  execSync(`node_modules/.bin/tsc -p ${dir}/tsconfig.build.json`, { stdio: 'inherit' })
}
console.log('build complete')
