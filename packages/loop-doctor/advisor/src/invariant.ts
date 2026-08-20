/**
 * Package-owned invariant companion for `@deepseek-ai/dsh-loop-doctor-advisor`.
 * @module @deepseek-ai/dsh-loop-doctor-advisor/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'

const PACKAGE_NAME = '@deepseek-ai/dsh-loop-doctor-advisor'

/** Cordis companion plugin name. */
export const name = 'loop-doctor-advisor-invariant'
/** Service required before the companion can reserve package ownership. */
export const inject = ['invariants']

/**
 * No runtime invariant: the advisor derives suggestions from the detector's signals; it
 * owns no session events or snapshots for a companion to enforce.
 */
const install: InvariantInstaller = () => {}

/**
 * Register this package's invariant companion.
 * @param ctx - Cordis context carrying the invariant service.
 * @returns the installed registration's disposer after setup succeeds.
 */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
