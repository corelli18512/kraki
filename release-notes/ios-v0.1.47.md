# Kraki for iPhone 0.1.47

- **Signing in when the network is slow**: if signing in takes longer than usual, the list header shows "Connecting…" with a spinner. Kraki now checks that the connection still works and keeps waiting (up to 25 seconds), so a slow sign-in finishes instead of starting over.
- **Every device shows the same status**: green means online. A gray dot with an **offline** tag means the computer is offline. A hollow ring means Kraki doesn't know yet; before you are signed in, a computer is never called offline. Amber means a computer just came online and is still connecting. iPhone, Mac and Windows now all show status this way.
- A conversation whose computer is offline says "*Name* is offline — messages will be sent when it reconnects" just above the message box. While Kraki is connecting, the title shows "Connecting…" with a spinner instead.
- Devices, the New Session computer list and Session Info say "Status unknown" until you are signed in.
- Smoother while replies stream in: saving messages no longer makes the screen stall now and then.
- While the agent is working, × on a photo that is still loading removes it, and Kraki stops preparing it.
