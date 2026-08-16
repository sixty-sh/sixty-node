/**
 * Frame capture, pointed at a filesystem.
 *
 * On a server the working directory is the repository root often enough to be
 * the right default, and it is what makes a captured frame comparable across
 * machines: `/home/runner/work/app/src/orders.js` and
 * `/Users/me/app/src/orders.js` are the same line, and only the relative half
 * of either is meaningful to a reader or linkable to a commit.
 */

import { configureStack } from '@sixty-sh/core/stack'

configureStack({ root: process.cwd() })

export * from '@sixty-sh/core/stack'
