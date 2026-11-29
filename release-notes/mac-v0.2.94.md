# Kraki for Mac 0.2.94

- **Starts faster**: Kraki for Mac now signs in with this Mac's own device key, which it keeps in your login keychain. A Mac that has signed in before connects in a moment instead of going through the slower full sign-in. If that doesn't work, Kraki quietly falls back to the full sign-in.
- **Signing in when the network is slow**: Kraki checks that the connection still works and keeps waiting (up to 25 seconds), so a slow sign-in finishes instead of starting over.
- **Every device shows the same status**: green means online. A gray dot with an **offline** tag means the computer is offline. A hollow ring means Kraki doesn't know yet; before you are signed in, a computer is never called offline. Amber means a computer just came online and is still connecting. iPhone, Mac and Windows now all show status this way.
- **While this Mac's built-in Kraki is starting**, its sessions show a **starting** tag with a spinner. New Session lists this Mac as "Starting…", not as offline, and the status line says "This Mac is starting…".
- While Kraki is connecting, the conversation title shows "Connecting…" with a spinner. A conversation whose computer is offline says "*Name* is offline — messages will be sent when it reconnects" just above the message box.
- Settings › Devices and Session Info say "Status unknown" until you are signed in. **Remove…** is no longer offered for this Mac while it is starting.
- Smoother while replies stream in: saving messages no longer makes the window stall now and then.
- While the agent is working, × on an image that is still being prepared removes it, and Kraki stops preparing it.
- Built-in Kraki stays at 0.39.1.
