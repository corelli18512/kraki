## Head 0.22.2

**Changes**
- **Edge sign-ins stay local**: an edge relay now renews its copy of the account service's answer for each device on its regular status poll, so a device in regular use keeps signing in at the edge in well under a second instead of waiting for the account service once a day. The edge asks only for devices whose answer is at least 12 hours old and that signed in there within the last 30 days; the account service answers only for devices that are still accepted with the same account and key, and a renewal never changes anything on the account service (no "last seen", no online state). A device removed, revoked, given a new key or deleted while a renewal is under way is never trusted again by it. The 24-hour limit is unchanged: an edge never trusts a device on an answer older than that. See [edge-local auth](../docs/edge-local-auth.md).
- Edges add a `last_used_at` column to their local auth cache on start (in place; existing rows are kept).
- Mixed versions behave as before: an edge on 0.22.1 or older never asks for renewals, and an account service on 0.22.1 or older never answers them. Update the main relay first, then the edges.
- No protocol change.
