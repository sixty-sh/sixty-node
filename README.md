# @sixty-sh/node

Zero-config drift detection agent for Node services.

It learns what your app normally does — per function, per query — and reports
when a deploy changed that. The signal that matters isn't latency, it's
**shape**: a query that returned 30 rows now returns 30,000, a function that made
1 database call now makes 20. On a warm database with staging-sized data those
barely move the clock, and then they take production down a week later.

## Install

```bash
npm install @sixty-sh/node
```

```js
// next.config.js — or vite.config.js / webpack.config.js
const { withSixty } = require('@sixty-sh/node/transform')
module.exports = withSixty({ /* your config */ })
```

```js
// server entry, before anything else
import { init } from '@sixty-sh/node'
init()
```

Set `SIXTY_API_KEY` and `SIXTY_SERVICE`. The release identifier is picked up
automatically from Vercel, Render, Railway, Fly, Heroku, or GitHub Actions — set
`SIXTY_RELEASE` if you deploy some other way. Deploys become comparison markers
the first time a new release reports; there is nothing to wire up.

Escape hatches: `// @sixty-ignore` above a function, or `include`/`exclude` globs
in the plugin options.

## Which database client you use

`init()` finds and instruments whichever of these is installed. Nothing to
configure, and more than one at a time is fine.

| client | how it is picked up | plans |
|---|---|---|
| `pg` | automatic | yes |
| `mysql2` | automatic — covers pools, `mysql2/promise` and `execute` | no |
| `postgres` (postgres.js) | automatic; pass `init({ postgresJs: sql })` in a workspace | yes |
| `mongodb` | automatic — covers Mongoose, which drives the same collections | no |
| `@prisma/client` | one line, below — Prisma 7 needs nothing at all | via `pg` |

In a pnpm workspace, hand the module over explicitly. Every package gets its own
symlinked `node_modules`, so resolving from the working directory can return a
*different copy* than the one the app imported — patched to no effect, and
silently.

```js
import pg from 'pg'
import mysql from 'mysql2'
init({ pg, mysql })
```

postgres.js always prefers an explicit handle, because the class to patch is
private to the library and only an instance can reach it:

```js
import postgres from 'postgres'
export const sql = postgres(process.env.DATABASE_URL)
init({ postgresJs: sql })
```

**Prisma is the one that cannot be installed behind your back.** Its interception
point, `$extends`, returns a *new* client rather than modifying the one it was
given, so the app has to use what it hands back:

```js
import { PrismaClient } from '@prisma/client'
import { instrumentPrisma } from '@sixty-sh/node'

export const prisma = instrumentPrisma(new PrismaClient())
```

On Prisma 7 that line is optional and harmless either way: Prisma 7 runs its SQL
through `pg`, which is already instrumented, so the extension detects that and
stays silent rather than counting two database calls for one.

## Exports

| specifier | what it is |
|---|---|
| `@sixty-sh/node` | `init()`, `instrumentPrisma()` |
| `@sixty-sh/node/transform` | the bundler plugin (`withSixty`) |
| `@sixty-sh/node/babel` | the Babel plugin, for Metro and friends |
| `@sixty-sh/node/register` | ESM loader hooks, for `--import` |
| `@sixty-sh/node/env` | environment resolution |
| `@sixty-sh/node/fingerprint` | operation identity |
| `@sixty-sh/node/sketch` | re-export of the core DDSketch |

## Privacy

SQL is normalized to a literal-free shape **inside your process**, before
anything leaves your network. Raw SQL and parameter values are never
transmitted.

## Tests

```bash
node --test "test/*.test.js"
```

## Documentation

[docs.sixty.sh](https://docs.sixty.sh)

## License

MIT
