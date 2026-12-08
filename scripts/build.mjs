// Builds all four loop-doctor packages: tsc emits lib/*.js + lib/*.d.ts.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const isWin = process.platform === 'win32'
const tsc = join('node_modules', '.bin', isWin ? 'tsc.cmd' : 'tsc')
const pkgs = ['detector', 'advisor', 'apply', 'tool-diagnose']
for (const pkg of pkgs) {
  const dir = `packages/loop-doctor/${pkg}`
  console.log(`build ${pkg}...`)
  execFileSync(tsc, ['-p', `${dir}/tsconfig.build.json`], {
    stdio: 'inherit',
    shell: isWin,
  })
}
console.log('build complete')
