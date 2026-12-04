# Kraki for Windows 0.1.15

- **One Kraki per PC user**: each launch used to start more background copies of Kraki (up to 11, at full CPU), and the PC flipped between online and offline. Now only one runs. "Quit and Go Offline" and "Take This PC Offline" stay offline, and the window shows "This PC is offline" with a way back.
- **Never stuck on "Connecting…"**: the window connects with the built-in Kraki's sign-in, including an API key, says what's wrong when it can't, and offers "Sign in with a code" up front. Settings has Copy Diagnostics.
- **Removing this PC** in Devices on another device signs it out instead of letting it come straight back.
- **Setup**: says that Kraki brings no AI of its own and what each coding agent needs (its own account, usually a paid plan); install guides lead to each agent's beginner page. When the chosen agent has no model it can use, the new-session box says why Send is off.
- After a short offline gap, replies catch up at once instead of pausing for half a minute.
- Signing in with another account clears the previous account's chats and drafts from this PC. A computer that is offline still shows its history and any pending approval.
- A running tool shows how long it has been running. The window polls less while hidden.
- Built-in Kraki is now 0.39.2: GitHub Copilot CLI 1.0.113+ works again, Claude Code through a company endpoint or relay keeps its own model, Codex offers your configured model first.
