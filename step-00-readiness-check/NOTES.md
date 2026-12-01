# Step 00 notes: readiness check

Fork: https://github.com/QASIMkhan1212/learn-mcp

## Tool versions (Windows, checked on 2 December 2026)

| Tool | Version | Ready? |
| --- | --- | --- |
| Node.js | v24.15.0 | Yes (needs 24 or later) |
| npm | 11.17.0 | Yes |
| Git | 2.47.1.windows.1 | Yes |
| Wrangler (via `npx`) | 4.170.0 | Yes |

## The seven checks

| Check | Passed? | What I read / what I learned |
| --- | --- | --- |
| 1. Git and GitHub | Yes | I can commit and tag with both the command line and GitHub Desktop. Nothing to read. |
| 2. The terminal | Yes | An environment variable set with `export` (or `$env:` in PowerShell) lives only in the shell where it was set. A new terminal window starts fresh, so `echo` prints nothing there. |
| 3. Reading TypeScript | Not yet | I was not sure of the answers. The correct answers: (1) `{ ok: false, message: "sku and a positive whole quantity are required" }`, because `2.5` fails `.int()` and validation stops before any request is sent. (2) `await` waits for the `fetch` promise to resolve before the next line uses it. (3) `{ ok: false, message: "Stock service answered 404" }`. To read: book sections 14.4, 14.5 and 14.8. Then retake the test. |
| 4. HTTP, JSON and APIs | Yes | A repo that does not exist answers `404 Not Found`. |
| 5. SQL basics | Not yet | The query returns exactly one row: `Karachi Foods \| 500`. `WHERE o.total > 100` removes order 12 (total 50) before grouping, so Lahore Traders drops out. To read: book sections 19.2 and 19.3. Then retake the test. |
| 6. Keeping secrets safe | Partly | I would delete the key from the account and from the fork. The right order is: rotate first (make a new key, revoke the old one), because the fork is public and the key may already be copied. Deleting the commit is not enough. To read: 14.7 "Where does the key go?", field guide F0 and 17.8. Then retake the test. |
| 7. Working with Claude in a Claude project | Yes, with one change | I work in a Claude project ("Mcp Apps") with my fork attached. The bootcamp default is "Claude never commits or pushes". I changed that on purpose: I told Claude it may commit and push to my fork. I still read the diffs on GitHub, I deploy and connect clients myself, and I decide when a step is tagged done. |

## Next

Retake checks 3, 5 and 6, update their rows, then start Step 01.
