/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-loop-doctor-detector`.
 * @module @deepseek-ai/dsh-loop-doctor-detector/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-loop-doctor-detector'

/** Cordis companion plugin name. */
export const name = 'loop-doctor-detector-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: the detector is a read-only observer of the session log; it owns no
 * session events or snapshots for a companion to enforce.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
