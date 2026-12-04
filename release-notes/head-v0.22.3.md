## Head 0.22.3

**Changes**
- **Removing a computer signs it out.** Devices › Remove on a computer used to delete only the record; the computer's Kraki signed in again with the credential it keeps (API key or saved GitHub token) and came straight back. The relay that decides sign-ins (the account service, or a single relay) now remembers removed computers (new table `removed_devices`, created on start, schema 16) and answers their sign-in with the new auth error `device_removed`, also in its device status answers to edges. Kraki 0.39.2 and later sign out on it; older versions treat it as an error and don't sign in again. Phones and browsers are only forgotten, as before.
- Signing in again on purpose with the account's credential clears the removal. A removal made while a sign-in is waiting for GitHub wins over that sign-in, and an account deleted meanwhile stays deleted. Deleting an account also covers its removed computers. Removal records are kept for 365 days.
- The relay's npm package asks for Node 22.14 or later.

**Deploy**: the account service (main relay) first, then the edges.
